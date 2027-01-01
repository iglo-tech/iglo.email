// The deliberate differences from listmonk, one per row of docs/design/07-api-and-ui.md, with the
// documented operations each changes. `applies` entries select one "METHOD /path", every path that
// contains a text, `*id` (a numeric path ID) or `*secured` (every authenticated operation).
export interface Difference {
  area: string;
  summary: string;
  applies: Array<string>;
}

export const differences: Array<Difference> = [
  {
    area: "Admin Content-Security-Policy (B3)",
    summary:
      "Every /_/admin HTML response has the D71 policy, and every response has `nosniff`; upstream has neither. Script is same-origin assets only, Alpine is its CSP build, and an appearance script is held to the same limits.",
    applies: [],
  },
  {
    area: "Remote images in the rich-text editor (B3)",
    summary:
      "Not requested until the operator asks, which reloads that campaign with ?remote_images=1 (D71). Upstream loads them on open. The stored body is unchanged.",
    applies: [],
  },
  {
    area: "Templates (M1.8 in progress)",
    summary:
      "D54 validates final stored type/candidate, preserves the old default on invalid set-default, uses literal case-insensitive name search and signed 64-bit IDs, omits the visual sample, and applies a scriptless CSP to previews.",
    applies: ["/api/templates"],
  },
  {
    area: "SQL in `query` parameters (`/api/subscribers?query=…`, `/api/subscribers/query/*`)",
    summary: "SQLite dialect, not Postgres.",
    applies: [
      "GET /api/subscribers",
      "/api/subscribers/query/",
      "GET /api/subscribers/export",
      "DELETE /api/subscribers",
      "PUT /api/subscribers/blocklist",
      "PUT /api/subscribers/lists",
    ],
  },
  {
    area: "Raw subscriber SQL safety (M1.7)",
    summary:
      "Fragments with `;`, comments, unterminated quotes or parentheses that close the wrapper are refused with 400 (upstream accepts e.g.",
    applies: ["GET /api/subscribers", "/api/subscribers/query/", "GET /api/subscribers/export"],
  },
  {
    area: "Bulk subscriber actions with webhooks (M2.6)",
    summary:
      "`PUT /api/subscribers/blocklist`, `DELETE /api/subscribers`, `PUT /api/subscribers/lists` (`unsubscribe`, or `add` with status `unsubscribed`) and `/api/subscribers/query/{delete,blocklist,lists}` return 400 with a message to narrow the selection, and write nothing, when the selection times the matching enabled…",
    applies: [
      "PUT /api/subscribers/blocklist",
      "DELETE /api/subscribers",
      "PUT /api/subscribers/lists",
      "/api/subscribers/query/",
    ],
  },
  {
    area: "Subscriber search (M1.7)",
    summary:
      "`search` matches whole words, word prefixes and e-mail addresses case-insensitively through FTS5; a substring that starts inside a word (`lice` for `Alice`) does not match.",
    applies: ["GET /api/subscribers", "GET /api/subscribers/export"],
  },
  {
    area: "Subscriber export attributes (M1.7)",
    summary:
      "A subscriber stored without attributes exports `{}`; upstream exports `null` when attributes were omitted at creation.",
    applies: ["GET /api/subscribers/export"],
  },
  {
    area: "Overflowing numeric route IDs",
    summary:
      'Positive IDs above `9223372036854775807` return HTTP 400 with `{"message":"invalid ID"}` before storage access, instead of upstream\'s saturated ID and database-error 500.',
    applies: ["*id"],
  },
  {
    area: "List IDs within signed 64-bit range but above PostgreSQL integer range",
    summary:
      "SQLite accepts these identities: a missing list GET/PUT returns 400 List not found and DELETE returns success; pinned PostgreSQL returns a database-error 500.",
    applies: ["/api/lists/{id}"],
  },
  {
    area: "Request-path normalization",
    summary:
      "Bun removes literal or encoded `.` / `..` segments and rewrites literal backslashes to slashes before routing; the canonical target determines the response.",
    applies: [],
  },
  {
    area: "Embedded static asset methods",
    summary:
      "HEAD returns the corresponding GET resource metadata without a body (200 for an existing asset, 404 for a missing one), instead of upstream's 405.",
    applies: [],
  },
  {
    area: "Explicit API credentials with a session cookie",
    summary:
      "A nonempty Authorization header selects the API identity and never falls back to the cookie on failure.",
    applies: ["*secured"],
  },
  {
    area: "Password login",
    summary:
      "Passwords keep their exact contents, including surrounding spaces, consistently with creation.",
    applies: [],
  },
  {
    area: "Cookie-backed mutations and password login",
    summary:
      "Require session-bound CSRF / pre-login nonce protection, reject foreign Origin on unsafe requests, and rate-limit password-login POSTs by transport peer IP.",
    applies: ["*secured"],
  },
  {
    area: "Initial administrator setup",
    summary:
      "Provision only from the explicit bootstrap environment pair when there are no users; no unauthenticated first-account claim form.",
    applies: [],
  },
  {
    area: "Session revocation",
    summary:
      "Disabling/deleting/changing authentication identity revokes retained sessions; re-enabling does not revive them.",
    applies: ["/api/users"],
  },
  {
    area: "Header-only API logout",
    summary:
      "Return the ordinary success envelope without claiming token revocation when no cookie session exists.",
    applies: ["POST /api/logout"],
  },
  {
    area: "Invalid user/list role on user creation or update",
    summary: "Return HTTP 400 with a safe invalid-role message before writing.",
    applies: ["POST /api/users", "PUT /api/users/{id}"],
  },
  {
    area: "Human/API account type conversion",
    summary:
      "Password-login humans require a fresh password when converted from API type; conversion to API clears the human credential and disables password login.",
    applies: ["PUT /api/users/{id}"],
  },
  {
    area: "API-user profile updates",
    summary:
      "A name-only PUT /api/profile succeeds without human email/password; supplied email/password and account-control fields cannot change its API credential or account identity.",
    applies: ["PUT /api/profile"],
  },
  {
    area: "Last human Super Admin type conversion",
    summary:
      "Reject converting the last enabled human Super Admin to API type with the existing needSuper error.",
    applies: ["PUT /api/users/{id}"],
  },
  {
    area: "Last usable administrator",
    summary:
      "An update or delete that would leave no enabled human Super Admin with password login and a password is refused with the usual `needSuper` 400.",
    applies: ["PUT /api/users/{id}", "DELETE /api/users"],
  },
  {
    area: "Partial updates to the sole human Super Admin",
    summary:
      "Omitted/zero user_role_id and omitted/empty status retain stored values before the administrator guard; a safe ordinary update succeeds.",
    applies: ["PUT /api/users/{id}"],
  },
  {
    area: "Wrong-kind role update",
    summary:
      "User/list role update routes reject a target of the other type or a child role with 400 invalid ID.",
    applies: ["PUT /api/roles/users/{id}", "PUT /api/roles/lists/{id}"],
  },
  {
    area: "Shared Inbox owner senders",
    summary:
      "An unmapped local identity needs explicit instance authorization and validation. Only the owner can use it.",
    applies: [],
  },
  {
    area: "Local domain assignments",
    summary:
      "The instance administrator manages historical access by exact domain. Legacy mappings are read-only. Domain management is outside the project API and MCP.",
    applies: ["/api/inbox"],
  },
  {
    area: "Shared Inbox reads",
    summary:
      "After activation a project sees only copies whose complete evidence resolves exclusively to its current project ID. Counts, search, files and message links follow that scope.",
    applies: ["/api/inbox"],
  },
  {
    area: "Shared mailbox changes",
    summary:
      "After activation only the owner mount administers shared mailboxes. Project reads omit hidden identities and signatures.",
    applies: ["/api/inbox/mailboxes"],
  },
  {
    area: "Shared Inbox writes",
    summary:
      "After activation pass the current access revision on every mutation. Thread actions require the observed version or explicit message IDs, and attachment changes require the draft revision.",
    applies: ["/api/inbox"],
  },
  {
    area: "Shared Inbox imports",
    summary:
      "After activation project imports require independent proof. Without a provider, project submissions are refused and MCP omits both import tools.",
    applies: ["/api/inbox/import", "POST /api/mcp"],
  },
  {
    area: "Inbox MCP (D221)",
    summary:
      "The instance host has its own MCP endpoint for the shared Inbox, with bearer tokens that the instance administrator issues. It reads mail and saves drafts, and cannot send or delete mail. Its routes are not in this document.",
    applies: [],
  },
  {
    area: "Inbox permissions and settings (B192a, D208)",
    summary:
      "Super Admin gains inbox:get, inbox:send and inbox:manage. Receiving settings are instance-wide and the S3 secret is masked.",
    applies: ["/api/roles"],
  },
  {
    area: "Inbox and 1:1 mail (B192c, D208)",
    summary:
      "listmonk has no inbox: every /api/inbox route is native, and answers 404 while the instance setting `inbox.enabled` is off, whatever the credentials. A 1:1 message passes the address policy but not the subscriber's status, runs no template and is never tracked, retried or listed under /api/sends. Its bounces and complaints stay on the message: they add no bounce record and change no subscriber.",
    applies: ["/api/inbox", "GET /api/bounces"],
  },
  {
    area: "Sender blocks (#399) and mutes (#402)",
    summary:
      "Instance session only, like unrouted/waiting: GET, POST and DELETE /api/instance/inbox/sender-blocks manage address and domain sender rules (a block drops matching copies in intake, a mute files them in the archive without push; a block may also retroactively move or delete existing conversations). No project mount serves these routes and they stay outside this document and MCP.",
    applies: [],
  },
  {
    area: "Sender trust tiers (#400)",
    summary:
      "GET and POST /api/inbox/contacts/trust read and set one sender's trust tier in one mailbox: trusted when the user marked them always-allow (the manual mark the POST sets or clears, with inbox:send) or history earns it (sent mail, an answered or starred thread), seen when they only wrote to us, unknown with no contact. Clearing the manual mark never revokes history-derived trust. In shared mode a project reaches only addresses in mail visible to it in that mailbox (404 outside), since one mailbox can serve several projects. Compose autocomplete still suggests seen and trusted alike.",
    applies: ["GET /api/inbox/contacts/trust", "POST /api/inbox/contacts/trust"],
  },
  {
    area: "Report spam from this sender (#404)",
    summary:
      "POST /api/inbox/threads/report-spam-sender moves every inbox/archive conversation from an exact address or exact domain to spam, in the mount's scope (mailbox via the body), through the thread patch paths; preview: true only counts them. inbox:send, like PATCH /threads. No sender rule is created; the moved inbound messages leave spam samples behind (#403).",
    applies: ["POST /api/inbox/threads/report-spam-sender"],
  },
  {
    area: "Retroactive spam sweep (#405)",
    summary:
      "POST /api/inbox/retro-sweep/preview (inbox:get) judges stored inbox/archive mail against antispam rules and lists the hits without moving or counting anything; POST /api/inbox/retro-sweep/apply (inbox:send) re-judges the named conversations at execution time and moves only still-matching ones to spam in batches of 200 — in shared scope only the matching messages, in legacy scope whole conversations, with mixed ones counted skipped_mixed and left in place. Evaluable on stored data: unknown-unverified (via the live marker stored with the verdicts at delivery, pre-marker rows inferred from non-empty verdicts), dmarc-fail-unknown, spf-dkim-both-fail, brand-impersonation and spam-memory in full, homoglyph-subject on the stored subject, dangerous-attachment by extension only. volume-* (current-rate windows) and bulk-archive (headers never stored) are answered as skipped rules with reasons, never evaluated. The delivery mode of a rule does not gate the sweep, moved messages teach spam samples like a manual report, and Not spam reverses a move per conversation.",
    applies: ["POST /api/inbox/retro-sweep/preview", "POST /api/inbox/retro-sweep/apply"],
  },
  {
    area: "Reported spam memory (#403)",
    summary:
      "GET and DELETE /api/inbox/spam-samples list and forget the samples a manual Report spam left (inbox:get/inbox:send). Matching is instance-wide in shared mode; listing and forgetting there are owner-only (like sender-blocks), so project mounts answer 404; legacy projects manage their own. Forgetting never un-files delivered copies.",
    applies: ["GET /api/inbox/spam-samples", "DELETE /api/inbox/spam-samples/{id}"],
  },
  {
    area: "Antispam hits (#401)",
    summary:
      "The instance owner alone reads what the antispam rules caught, at GET /api/instance/inbox/filter-hits, with the instance session. Project mounts answer 404, and the route is not in this document.",
    applies: [],
  },
  {
    area: "Inbox address filter",
    summary:
      "With a mailbox, identity filters conversations by delivery address or sender. An @domain matches every address at that exact domain in the mailbox.",
    applies: ["GET /api/inbox/threads"],
  },
  {
    area: "Inbound mail (B192b, D209)",
    summary:
      "The instance receives signed SES notices at /webhooks/service/ses/inbound. Only the instance admin can check S3, list and dismiss waiting mail, retry failed repairs and pending deliveries held for an ownership change, or list, retry and discard unrouted mail.",
    applies: [],
  },
  {
    area: "Retained inbound mail (B192i, D211)",
    summary:
      "Only the instance admin can list retained originals and re-ingest one or all without sending notifications.",
    applies: [],
  },
  {
    area: "Inbox app and compressed files (B192f, D208)",
    summary:
      "The instance host checks the session before serving /_/inbox or its bundles. The worker, manifest and icons are public. A project's own host redirects to its mail on the instance host. All of it is 404 while the inbox is off. Embedded scripts, styles, SVG and HTML are sent gzipped to a client that accepts it.",
    applies: [],
  },
  {
    area: "Inbox overview and Web Push (B192e, D208)",
    summary:
      "New instance routes for the inbox overview and push devices, with the instance session only and only while the inbox is on; they are not in this document. The instance logout takes an optional `push_subscription` and removes that device with the session, also while the inbox is off. The Projects page shows unread, waiting and unrouted mail.",
    applies: [],
  },
  {
    area: "Assigned-role deletion",
    summary:
      "Reject deletion of roles assigned as either user or list roles with 400 cantDeleteRole.",
    applies: ["DELETE /api/roles/{id}"],
  },
  {
    area: "Role writes with list permissions",
    summary: "Commit the parent and child permission replacement atomically.",
    applies: ["POST /api/roles/lists", "PUT /api/roles/lists/{id}"],
  },
  {
    area: "TOTP challenge and factor changes",
    summary:
      "Extend D26 nonce/Origin, peer limits, revocation and live-state rechecks through bounded single-use five-minute challenges.",
    applies: ["/api/users/{id}/twofa"],
  },
  {
    area: "Role-name search",
    summary:
      "Case-insensitive literal substring after upstream whitespace normalization; no PostgreSQL dictionary stemming or SQL wildcard expansion.",
    applies: ["GET /api/roles/users", "GET /api/roles/lists"],
  },
  {
    area: "Role error diagnostics",
    summary:
      "Keep error status and localized field/operation context, but omit submitted invalid permission strings and storage-engine details.",
    applies: ["/api/roles/"],
  },
  {
    area: "Missing/null user-role permissions",
    summary:
      "POST/PUT user-role requests return 400 Invalid fields: permissions without writing, rather than upstream's constraint-error 500; explicit [] remains valid.",
    applies: ["POST /api/roles/users", "PUT /api/roles/users/{id}"],
  },
  {
    area: "List-name query search/deletion",
    summary:
      "Use the normalized case-insensitive literal substring policy for both collection search and query deletion; no PostgreSQL dictionary stemming or wildcard expansion.",
    applies: ["GET /api/lists", "DELETE /api/lists"],
  },
  {
    area: "List description update",
    summary: "An explicitly supplied empty description clears the field; omission/null retains it.",
    applies: ["PUT /api/lists/{id}"],
  },
  {
    area: "Overlong list tags",
    summary:
      "After compatible normalization, reject tags longer than 100 Unicode characters with 400 Invalid fields: tags and no write on POST/PUT.",
    applies: ["POST /api/lists", "PUT /api/lists/{id}"],
  },
  {
    area: "XML list request resources",
    summary:
      "Keep XML writes, but reject DTD/custom/external entity declarations and nesting beyond 64 levels with safe 400 under the existing body limit.",
    applies: ["POST /api/lists", "PUT /api/lists/{id}"],
  },
  {
    area: "Read-only list input metadata",
    summary:
      "Ignore response-only and unknown fields in JSON/XML list writes; validate only the writable fields and the document/resource boundary.",
    applies: ["POST /api/lists", "PUT /api/lists/{id}"],
  },
  {
    area: "NUL in writable subscriber names or attributes",
    summary:
      "Final bound names and recursive attribute keys/string values containing U+0000 return safe HTTP 400 before any write; upstream returns database-error 500.",
    applies: ["POST /api/subscribers", "PUT /api/subscribers/{id}", "PATCH /api/subscribers/{id}"],
  },
  {
    area: "Subscriber/membership ID width",
    summary:
      "Signed-64-bit native selectors and ordinary missing results instead of PostgreSQL int32 width errors; missing create/update list IDs retain normal selection semantics.",
    applies: ["/api/subscribers"],
  },
  {
    area: "Subscriber duplicate-email update",
    summary:
      "PUT/PATCH and external PUT return safe 409 E-mail already exists. with no write, consistent with POST.",
    applies: [
      "PUT /api/subscribers/{id}",
      "PATCH /api/subscribers/{id}",
      "PUT /api/subscribers/external",
    ],
  },
  {
    area: "Duplicate subscriber membership selectors",
    summary: "Apply an explicit authorized action once per unique subscriber/list pair.",
    applies: ["PUT /api/subscribers/lists", "/api/subscribers/query/lists"],
  },
  {
    area: "Blocklisted subscribers (D81, B19)",
    summary:
      "Every way into blocklisted unsubscribes all memberships, and no add or confirm gives a blocklisted subscriber a live one. Upstream leaves memberships confirmed.",
    applies: [
      "PUT /api/subscribers/{id}",
      "PATCH /api/subscribers/{id}",
      "PUT /api/subscribers/lists",
      "/api/subscribers/query/lists",
    ],
  },
  {
    area: "List opt-in change (D82, B19)",
    summary:
      "A change of optin from double to single is refused with 400 while the list has unconfirmed members; single to double is allowed. Upstream changes it freely.",
    applies: ["PUT /api/lists/{id}"],
  },
  {
    area: "Archived lists on the public form (D82, B19)",
    summary:
      "The public subscription endpoints ignore archived lists; upstream subscribes to them by UUID.",
    applies: ["POST /api/public/subscription"],
  },
  {
    area: "Empty public subscription form (D119, B121)",
    summary:
      'GET /subscription/form with no public list answers 200 with the branded "No lists available to subscribe." message. Upstream answers 500, which pages the operator for a configuration state.',
    applies: [],
  },
  {
    area: "Privacy and blocklist need a paired send or campaign (D126, B123)",
    summary:
      "`/subscription/export/:subUUID` and `/subscription/wipe/:subUUID` are 404: a subscriber UUID alone reaches no privacy action. Export, wipe and blocklist act only through a send or campaign that paired the subscriber (`/m/:sendUUID/…`, `/subscription/:campUUID/…`), and an unpaired path answers 404 and writes nothing. Upstream acts on the subscriber UUID alone.",
    applies: [],
  },
  {
    area: "Suppression after a self-wipe (B124, D125)",
    summary:
      "A self-wipe leaves a keyed-hash suppression of the address and external ID. While it stands, a create or import takes no list, a public signup joins only double opt-in lists (unconfirmed, with its opt-in mail), and an event's grant answers `suppressed` and grants nothing. Only the person's own confirmation clears it, or an operator's `DELETE /api/suppressions`. A transactional sequence still starts. Upstream has no such state: the next create re-opts the person.",
    applies: [
      "POST /api/subscribers",
      "POST /api/import/subscribers",
      "POST /api/public/subscription",
    ],
  },
  {
    area: "Placeholder, transactional and view links (D126, r1)",
    summary:
      "The placeholder campaign's manage page and save change pending opt-ins only: no name, no confirmed list, no blocklist. A transactional send's manage link names its own paired send path, which manages confirmed lists and the name, and blocklist and privacy are refused there. A transactional mail carries no unsubscribe_url. View in browser answers only a subscriber the campaign was delivered to. Upstream acts on the subscriber UUID alone.",
    applies: [],
  },
  {
    area: "View pixel pairing (D126, r2)",
    summary:
      "The view pixel records a view only for a campaign the runner delivered: with individual tracking, to the subscriber it names; without it, the dummy-subscriber pixel of a campaign with any delivery, and a pixel naming a subscriber the campaign was delivered to, recorded with no subscriber. Every other request gets the same image and records nothing. Upstream counts every pixel.",
    applies: [],
  },
  {
    area: "Subscriber writable input",
    summary:
      "Ignore read-only/unknown metadata and validate the writable DTO; resolve PATCH omissions at commit time.",
    applies: ["POST /api/subscribers", "PUT /api/subscribers/{id}", "PATCH /api/subscribers/{id}"],
  },
  {
    area: "Single subscriber membership action",
    summary: "The path ID is sufficient; body ids need not repeat it.",
    applies: ["PUT /api/subscribers/lists/{id}"],
  },
  {
    area: "Session duration changes",
    summary:
      "New sessions capture an immutable expiry; retained/expired sessions keep their original lifetime.",
    applies: ["PUT /api/settings"],
  },
  {
    area: "NUL in final writable settings",
    summary:
      "After binding/normalization, reject NUL-bearing strings/map keys with safe 400/no write rather than upstream database-error 500.",
    applies: ["PUT /api/settings"],
  },
  {
    area: "Settings bootstrap root URL",
    summary:
      "GET projects the effective bootstrap root; full snapshot PUT ignores this read-only field and per-key mutation returns safe 400/no write.",
    applies: ["/api/settings"],
  },
  {
    area: "Per-key settings updates",
    summary:
      "Recognized writable keys receive full-candidate typed/invariant validation; unknown/read-only or invalid values fail safely without mutation.",
    applies: ["PUT /api/settings/{key}"],
  },
  {
    area: "Settings application",
    summary:
      "Supported policy changes take effect in-process; successful update envelope remains data:true.",
    applies: ["PUT /api/settings"],
  },
  {
    area: "Secrets of new settings items (B51)",
    summary:
      "A new SMTP server, bounce mailbox or messenger never takes another item's password, and a new SMTP server never takes a DKIM key from a stored item without a uuid. Upstream copies a stored password or DKIM key into any new item whose uuid is blank. Seeded SMTP and bounce defaults carry fixed uuids. B56: an SMTP server or bounce mailbox with auth none stores no password, typed or stored (upstream keeps the stored one), and so does an SMTP server with an empty auth protocol, which sends without login. A save with two items of one list sharing a uuid is refused with 400 (upstream keeps both secrets). B57: a bounce mailbox with an empty auth protocol keeps its password, since upstream's POP login runs for it.",
    applies: ["PUT /api/settings", "PUT /api/settings/{key}"],
  },
  {
    area: "Masked secrets sent back (D210)",
    summary:
      "A secret that is only `•` characters is the mask a read serves and keeps the stored secret, as an empty one does, so a read saved back unchanged changes nothing; a value that holds any other character is a new secret. A mask with no stored secret behind it is refused with 400. Upstream stores the mask as the new secret.",
    applies: ["PUT /api/settings", "PUT /api/settings/{key}"],
  },
  {
    area: "Settings SMTP test",
    summary:
      "Authorized sends return data:[] on SMTP acceptance, safe error categories on failure, and 429 at capacity. A masked password is refused with 400: the test uses the posted password, and a project does not read the instance's stored one (D210). With an empty auth protocol or none the password is ignored.",
    applies: ["POST /api/settings/smtp/test"],
  },
  {
    area: "Dropped update-check setting",
    summary: "Native app.check_updates stays false/no-op and cannot be enabled.",
    applies: ["/api/settings"],
  },
  {
    area: "Template bodies",
    summary: "Liquid, not Go templates.",
    applies: ["/api/templates"],
  },
  {
    area: "Template updates",
    summary:
      "Resolve omission against stored state and immutable type; explicit valid empties/null body_source clear fields; reject conflicting type and final writable NUL safely.",
    applies: ["PUT /api/templates/{id}"],
  },
  {
    area: "Template default target",
    summary: "Invalid/missing/non-campaign target fails400 without changing the current default.",
    applies: ["PUT /api/templates/{id}/default"],
  },
  {
    area: "Template search/identity",
    summary: "Normalized literal case-insensitive substring and exact native signed64-bit IDs.",
    applies: ["GET /api/templates"],
  },
  {
    area: "Template resources and lookup",
    summary:
      "Finite input/output/intermediate/work budgets and documented reviewed Liquid capabilities; bounded serialized render context, embedded own-name allowlist, no file/URL fallback.",
    applies: ["/api/templates"],
  },
  {
    area: "Template previews and diagnostics",
    summary:
      "Scriptless sandbox, no popups/forms/base navigation, inline styles/data images only; safe localized field/compile/render categories without source/data/library details.",
    applies: ["GET /api/templates/{id}/preview", "POST /api/templates/preview"],
  },
  {
    area: "Deferred visual templates",
    summary: "Reject campaign_visual writes with safe400 and omit its bootstrap sample.",
    applies: ["POST /api/templates", "PUT /api/templates/{id}"],
  },
  {
    area: "Campaign content (M3.1)",
    summary:
      "Subjects, bodies, alt bodies, `from_email` and header values are Liquid (D9); the generated opt-in body links `{{ optin_url }}`.",
    applies: ["POST /api/campaigns", "PUT /api/campaigns/{id}"],
  },
  {
    area: "Campaign search (M3.1)",
    summary:
      "`query` (collection and bulk deletion) is a literal case-insensitive substring of `name subject` (Unicode case variants, as subscriber search, so `KRAKÓW` finds `Kraków`), without PostgreSQL text-search stemming.",
    applies: ["GET /api/campaigns", "DELETE /api/campaigns"],
  },
  {
    area: "Campaign Markdown conversion (M3.1)",
    summary:
      "`POST /api/campaigns/:id/content` uses Bun's built-in Markdown API (D113): no goldmark automatic heading IDs or typographer.",
    applies: ["POST /api/campaigns/{id}/content"],
  },
  {
    area: "Markdown task list markup (B106)",
    summary:
      'Task items write Bun\'s markup: `<li class="task-list-item">` and `<input type="checkbox" class="task-list-item-checkbox" disabled checked>`, where goldmark writes the checkbox without classes. The same checkbox and text.',
    applies: [
      "GET /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/content",
      "POST /api/campaigns/{id}/test",
    ],
  },
  {
    area: "Markdown table width (B106)",
    summary:
      "A table wider than 128 columns is not a table: its rows render as a paragraph of pipes, because Bun's Markdown API recognizes at most 128 columns.",
    applies: [
      "GET /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/content",
      "POST /api/campaigns/{id}/test",
    ],
  },
  {
    area: "Markdown table header rule (GFM, unchanged)",
    summary:
      "A table whose header row and delimiter row differ in cell count is not a table, as GFM says; goldmark builds one with an empty header cell.",
    applies: [
      "GET /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/content",
      "POST /api/campaigns/{id}/test",
    ],
  },
  {
    area: "Campaign archive slug conflicts (M3.1)",
    summary:
      "A duplicate `archive_slug` on create, update or `PUT /:id/archive` returns 409 `Archive slug already exists.` with no write, instead of the database-error 500.",
    applies: ["POST /api/campaigns", "PUT /api/campaigns/{id}"],
  },
  {
    area: "Campaign JSON fields (M3.1)",
    summary:
      "`archive_meta` null or omitted keeps the stored object (upstream stores JSON `null`); a non-object is 400.",
    applies: ["POST /api/campaigns", "PUT /api/campaigns/{id}"],
  },
  {
    area: "Campaign link redirect (M3.1)",
    summary:
      "`GET /link/:linkUUID/:campUUID/:subUUID` redirects only a link registered by that campaign's own rendered content (`campaign_links`); any other registered link is a 404, also with `privacy.disable_tracking`.",
    applies: [],
  },
  {
    area: "Campaign previews (M3.1)",
    summary:
      "The scriptless sandbox CSP of template previews (D54), not upstream's `allow-scripts allow-popups`.",
    applies: ["/api/campaigns/{id}/preview", "POST /api/campaigns/{id}/text"],
  },
  {
    area: "Markdown link titles (D111, B104)",
    summary:
      'A link title must follow whitespace, as in CommonMark and in listmonk\'s goldmark v1.8.6, so `[x](u"a b")` and `[x](u(a b))` are text, not links with a title. Deliberate difference: `[x](<u>"t")`, an angle-bracket destination glued to its title, is text here, where goldmark makes a link with a title. A glued title without whitespace inside a plain destination stays part of the URL, as before. The scan is linear per link attempt (B104); the rows affect previews, content conversion and test sends.',
    applies: [
      "GET /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/preview",
      "POST /api/campaigns/{id}/content",
      "POST /api/campaigns/{id}/test",
    ],
  },
  {
    area: "Campaign running stats (M4.3)",
    summary:
      "`GET /api/campaigns/running/stats` lists only running campaigns the caller may read, by the collection's list scope, where upstream lists them all to anyone with `campaigns:get`.",
    applies: ["GET /api/campaigns/running/stats"],
  },
  {
    area: "Campaign test sends (M3.1)",
    summary:
      "Blocklisted subscribers are skipped (all blocklisted → `No known subscribers to test.`); the server's `email_headers` Cc/Bcc copies are not applied; at most 1,000 addresses per request and four concurrent test requests (429); all rendered parts of one message (subject, body, `from_email`, alt body, headers) share one…",
    applies: ["POST /api/campaigns/{id}/test"],
  },
  {
    area: "Campaign test links (D117)",
    summary:
      "A campaign test message is untracked, with plain target links and no view pixel. Its unsubscribe, manage, `List-Unsubscribe`, message and opt-in links name the test placeholder `00000000-0000-0000-0000-000000000001`, which answers the test page and changes nothing. Upstream tracks a test's links, and its unsubscribe link acts on the recipient.",
    applies: ["POST /api/campaigns/{id}/test"],
  },
  {
    area: "Campaign test Message-ID (D165)",
    summary:
      "A custom `Message-ID` in the app's own send or delivery form (`<uuid@host>`, `<uuid.uuid@host>`, any case, with or without brackets) is refused with 400 and nothing is sent. Upstream sends it.",
    applies: ["POST /api/campaigns/{id}/test"],
  },
  {
    area: "Campaign test subject (D124)",
    summary:
      "A campaign test message's subject starts with `[Test] `, as a step test's does. Upstream sends the subject as given, so a test reads like a real send.",
    applies: ["POST /api/campaigns/{id}/test"],
  },
  {
    area: "Campaign runner delivery (M3.2)",
    summary:
      "At-most-once: the cursor and a per-subscriber claim commit before a batch is sent; a crash skips at most that batch and logs its range.",
    applies: ["PUT /api/campaigns/{id}/status"],
  },
  {
    area: "Campaign cancel notification (B38)",
    summary:
      "`PUT /api/campaigns/:id/status` to `cancelled` sends `campaign-status` notification to `app.notify_emails` when configured. Upstream sends no notification on manual API cancel (`cmd/campaigns.go:571`, `pipe.go:273`), mailing `cancelled` only if a cancel races the pipe's last fetch (`pipe.go:281-300`).",
    applies: ["PUT /api/campaigns/{id}/status"],
  },
  {
    area: "Public signup answers (M2.5)",
    summary:
      "`has_optin` is true whenever a requested list is double opt-in and `app.send_optin_confirmation` is on.",
    applies: ["POST /api/public/subscription"],
  },
  {
    area: "Public opt-in (M2.5)",
    summary:
      "Only a POST confirms: `GET ?confirm=true` and `app.show_optin_page=false` still show the page. A POST confirms memberships that are `unconfirmed` only, so a forged `l` can't reverse an unsubscribe. `privacy.record_optin_ip` stores the client address from D60, so `X-Forwarded-For` counts only from a configured proxy.",
    applies: [],
  },
  {
    area: "Public view and archive pages (M2.5)",
    summary:
      "`/campaign/:campUUID/:subUUID` and archive pages render without view pixel or tracked links, and are served with a scriptless sandbox CSP.",
    applies: [],
  },
  {
    area: "Public export (M2.5)",
    summary:
      "The mailed `data.json` adds `sends` (newest 1,000 journal rows, no message bodies), shown when `privacy.exportable` has `campaign_views`, and `events` (first 1,000, at most 2 MiB), shown with `link_clicks`.",
    applies: [],
  },
  {
    area: "Public opt-in mail budget (M2.5)",
    summary: "One opt-in mail per address in ten minutes, whatever its pending lists.",
    applies: ["POST /api/public/subscription"],
  },
  {
    area: "Public rate limits (M2.5)",
    summary:
      "Per client per minute, from `security.public_rate_limit`: 30 `subscribe`, 60 `optin`, 300 `unsubscribe` POSTs (one budget for the campaign and `/m/` forms; mail providers post one-click from shared addresses), 10 `privacy` (export or wipe) POSTs by default; each is 1 to 1,000,000 and applies at once.",
    applies: ["POST /api/public/subscription"],
  },
  {
    area: "Public captcha (B4)",
    summary:
      "ALTCHA challenges and solutions keep upstream's wire format; the HMAC key is per process, as upstream, so a restart refuses earlier challenges. The served widget is in-house (D72). An hCaptcha siteverify answer that is not a 2xx JSON `success: true` within 5 s and 64 KiB is refused; upstream accepts an unparsable one. The JSON subscription API takes no captcha, as upstream.",
    applies: ["GET /api/public/captcha/altcha"],
  },
  {
    area: "Public CORS (M2.5, B4)",
    summary:
      "Origins of `security.trusted_urls` get upstream's CORS and preflight on `/api/public/*` and the ALTCHA widget script only: same origin matching, methods and headers, no credentials.",
    applies: ["/api/public/"],
  },
  {
    area: "`POST /api/tx` response",
    summary: "Returns the created sends instead of `true`.",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` memory budget (B6, [D74](09-decisions.md#d74-synchronous-attachment-sends-share-a-memory-budget-event-retention-joins-the-paced-loop))",
    summary:
      "Multipart bodies and synchronous sends with attachments share a 64 MiB per-process budget; a request that finds no room within 2 seconds gets 429 with Retry-After: 1 before anything is journaled.",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` recipients",
    summary: "Any email address can receive a transactional email.",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` atomic recipients",
    summary:
      "Every recipient is resolved and rendered before any write; an unknown `subscriber_id`/`subscriber_external_id` or a render failure returns 400 with no rows and no SMTP. listmonk sends to the found recipients and then returns 400.",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` blocklist",
    summary:
      "Blocklisted subscribers, and addresses that belong to one in any mode, get a `skipped` row (`subscriber_blocklisted`) and no mail, also when blocklisted after queueing; blocklisted `Cc`/`Bcc` mailboxes are removed and counted (`copies_blocklisted:<n>`) while the rest send; listmonk sends to them.",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` bounds",
    summary:
      "At most 100 recipients, 10 files, 4 MiB of attachments and a 5 MiB request (the M2.2 payload bounds).",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` idempotency conflict",
    summary:
      "A reused `idempotency_key` with a different request (any field except `async`) returns 409 with no write.",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` Message-ID",
    summary: "A caller `Message-ID` header is replaced by the journal ID (D53).",
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` marketing copies (M2.4)",
    summary:
      '`kind: "marketing"` with a `Cc` or `Bcc` header returns 400 with no rows and no SMTP; server `email_headers` copies are not applied to marketing sends. listmonk sends copies without checking their consent.',
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` marketing (M2.4)",
    summary:
      '`kind: "marketing"` requires `list_id` consent (`confirmed`, or `unconfirmed` on a single opt-in list) and the `marketing.min_interval` cap, else a `skipped` row (`not_subscribed`, `unconfirmed`, `unsubscribed`, `list_unavailable`, `frequency_cap`).',
    applies: ["POST /api/tx"],
  },
  {
    area: "`POST /api/tx` tracking (M2.4)",
    summary:
      "`track_link` and `track_view` in tx templates (both kinds) produce `/m/:sendUUID` tracked links and the view pixel, following `privacy.disable_tracking` and `privacy.individual_tracking`; listmonk's tx templates have no tracking functions.",
    applies: ["POST /api/tx"],
  },
  {
    area: "`source.*` settings (B150a)",
    summary:
      "Native project keys in GET/PUT `/api/settings` for the external source (15-external-sources section 2, D170, D188): `source.connector` (`pocketbase` or `iglo.base`, or empty for none), `source.url` (no connector or an empty URL is no source), `source.auth_collection`, `source.identity`, `source.password` (masked; a blank or masked value keeps the stored one only for the same URL and identity), the `source.events`, `source.recipients` and `source.users` mappings and `source.grant_lists` rules on this project's lists. A full PUT that omits them keeps them. While the instance's `sources.enabled` is off (the default on a new instance, D188) the GET leaves every `source.*` key out and a PUT naming one is a 400; nothing stored is lost. The instance key `sources.private_hosts` lists host names a source URL may resolve privately under `webhooks.block_private_addresses`.",
    applies: ["/api/settings"],
  },
  {
    area: "Sequences on a source (B150c)",
    summary:
      "Native API, changed for D172: a sequence carries `source` (`events` by default, or `external`, which needs a configured source and is fixed while the sequence has enrollments); `trigger.condition` on external sequences only, where `trigger.where` takes only `data.*` equalities; a `recipient` condition kind and no `sql` on external sequences; `POST /api/conditions/validate` takes `source` and `trigger`. Enrollments, the step preview and the step test take a string `trigger_external_id` and answer 503 for an unreachable source and 502 for a refusal. An external enrollment adds `trigger_external_id`, `trigger_occurred_at` and `error_since`, its timeline's trigger entry `external_id` and `unavailable`, and the exit reasons `trigger_missing` and `source_error`. Pushed-event sequences are unchanged. Since D180, `trigger_event_id` on `POST /api/enrollments` for an external sequence always answers 400, before the subscriber or the source is read.",
    applies: [
      "/api/sequences",
      "POST /api/conditions/validate",
      "POST /api/enrollments",
      "/api/enrollments/{id}/timeline",
    ],
  },
  {
    area: "Send time on a source (B150e)",
    summary:
      "No request or answer changes shape (D174). With a source configured, a step or campaign to a subscriber with an `external_id` uses the recipients view's current address and name, which `GET /api/subscribers/:id` then shows; a user the view no longer has is removed at send time (enrollment `canceled`, `subscriber_deleted`). A campaign recipient the source cannot give, or who left, is a `skipped` send with `subscriber_unavailable`; a view row with the opt-out field set is a `skipped` send with `unsubscribed`, and a marketing step to them ends the enrollment `exited`, `unsubscribed`. A campaign whose source is down stays `running` and sends nothing until the source answers.",
    applies: [
      "GET /api/subscribers/{id}",
      "/api/sends",
      "/api/enrollments",
      "GET /api/campaigns/{id}",
    ],
  },
  {
    area: "Sources module and connectors (B162a)",
    summary:
      "Native, changed for D188: the instance key `sources.enabled` (instance host only; a project write naming it is a 400) turns external sources on or off; it is off on a new instance and turned on by the upgrade when a project already names a source URL. While it is off a project's `GET /api/settings` leaves every `source.*` key out and a write naming one (full or one-key) is a 400 that says sources are off (a full write that omits them keeps them); `POST /api/settings/source/test` and `GET /api/settings/source/retries` answer `404 unknown endpoint` before authentication, and their MCP tools are neither listed nor callable; creating or saving an external sequence is a 400 naming `sources.enabled`, and the sequence and enrollment routes that read a source answer 409. The project key `source.connector` (empty, `pocketbase` or `iglo.base`, D190) names the connector: a source URL needs one, and validation messages name its display name. Test connection is a 400 without a connector or a URL. Stored settings, stream state and external enrollments are kept and held while off.",
    applies: [
      "/api/settings",
      "POST /api/settings/source/test",
      "GET /api/settings/source/retries",
      "/api/sequences",
      "POST /api/enrollments",
    ],
  },
  {
    area: "`marketing.min_interval` setting",
    summary:
      "Native key in GET/PUT `/api/settings` and `PUT /api/settings/marketing.min_interval`: an ISO 8601 duration (default `P7D`, empty disables), invalid values 400 with no write.",
    applies: ["/api/settings"],
  },
  {
    area: "Analytics (M3.3)",
    summary:
      "`from` and `to` accept ISO dates and date-times with an optional offset, read as UTC; any other Postgres spelling (`Jan 1 2026`, `yesterday`) is a 400 with `analytics.invalidDates`, where upstream's 500 is for unparsable text.",
    applies: ["/analytics/", "/api/dashboard/"],
  },
  {
    area: "Maintenance (M4.6)",
    summary:
      "Deletes run as many short transactions with the event loop free between them, not one statement.",
    applies: ["/api/maintenance/"],
  },
  {
    area: "Bounces (M3.4)",
    summary:
      "`order_by=campaign_name` sorts, and `type` outside the enum matches nothing, where upstream answers 500 from a missing column and a failed cast. `POST /webhooks/service/ses` believes only the SNS topics listed in `bounce.ses_topic_arns` and records at most 50 recipients, where upstream believes any signed message. Its certificate and confirmation URLs must name a real AWS region (`sns.eu-west-1.amazonaws.com`); upstream's pattern also matches the S3 bucket host `sns.s3.amazonaws.com`. Provider webhooks have a budget of 6,000 POSTs per client per minute, apart from the public forms, so a bounce burst is not refused at 300. With projects (B142, D156) the SES route is the instance's, with its bounce keys: served on the instance host and on hosts no project claims, `400 Unknown service.` on a project host, and with several projects a notice that names no single project is answered 200 and stored nowhere.",
    applies: ["/api/bounces", "/bounces", "POST /webhooks/service"],
  },
  {
    area: "Media uploads (M3.5)",
    summary:
      "At most 25 MiB per file (the request may add 64 KiB of multipart framing) and eight uploads in progress; over these, 413 and 429 with nothing stored.",
    applies: ["POST /api/media"],
  },
  {
    area: "Media search and deletion (M3.5)",
    summary: "`query` is a literal case-insensitive substring, as campaign search.",
    applies: ["GET /api/media", "DELETE /api/media/{id}"],
  },
  {
    area: "Media storage paths (M3.5)",
    summary: "A relative `upload_path` is under the data directory, not the working directory.",
    applies: ["POST /api/media"],
  },
  {
    area: "Media serving (M3.5)",
    summary:
      "The extension decides the type, never the type sent at upload. A JavaScript extension is `application/octet-stream`, so an upload cannot pass the admin's `script-src 'self'` (D71).",
    applies: [],
  },
  {
    area: "Media thumbnails (M3.5)",
    summary:
      "Not generated (01-scope.md). For PNG, GIF and JPEG, `thumb` and so `thumb_url` are the file itself, which renders in the admin UI; SVG as upstream; others `thumb_url: null`.",
    applies: ["/api/media"],
  },
  {
    area: "Media providers (M3.5)",
    summary:
      "Only `filesystem`. With `upload.provider: s3`, `POST /api/media` returns 400 and no file is stored or served, and a campaign with media pauses. All `upload.s3.*` settings still round-trip.",
    applies: ["POST /api/media"],
  },
  {
    area: "Campaign attachments (M3.5)",
    summary:
      "A campaign's media goes with every message, loaded for each batch through one instance-wide cache of 64 MiB by media ID, never inside a claim transaction; a pipe keeps IDs and no bytes.",
    applies: ["PUT /api/campaigns/{id}/status", "POST /api/campaigns/{id}/test"],
  },
  {
    area: "Inline images (M3.5)",
    summary:
      "`<img data-embed>` in a campaign's body and template becomes an inline part with a Content-ID and a `cid:` source in campaign and test sends, and in a transactional template, found by the file name of `src`, as upstream.",
    applies: ["POST /api/campaigns/{id}/test", "POST /api/tx"],
  },
  {
    area: "CSV import (M1.9)",
    summary:
      "`POST /api/import/subscribers` takes at most 100 MiB (the request may add 256 KiB of framing), else 413, and one upload at a time, else 400 as for a running import. A bad CSV that fails the import sends the `import-status` `failed` mail to `app.notify_emails` when configured: upstream's `LoadCSV` errors set `failed` without notifying (B38).",
    applies: ["/api/import/subscribers"],
  },
  {
    area: "Password reset (M4.1)",
    summary:
      "A user with TOTP continues to the factor challenge after a reset instead of being logged straight in.",
    applies: [],
  },
  {
    area: "Subscriber activity (M6.4)",
    summary:
      "`GET /api/subscribers/:id/activity` adds views and clicks of transactional and sequence sends, which upstream does not have, as rows whose campaign fields are null, and each array stops at 5,000 rows. `DELETE /api/subscribers/:id/activity/:type` clears those rows too.",
    applies: ["/api/subscribers/{id}/activity"],
  },
  {
    area: "Subscriber data export (M6.4)",
    summary:
      "`GET /api/subscribers/:id/export` adds the native sections of the mailed export: `sends` and `bounces` with `campaign_views`, `events` with `link_clicks`, under the same limits. A subscriber that does not exist is a 400 instead of upstream's 500.",
    applies: ["GET /api/subscribers/{id}/export"],
  },
  {
    area: "Bounce action settings (B21)",
    summary:
      "`bounce.actions` refuses a `count` outside 1 to 1000 and an `action` other than `none`, `unsubscribe`, `blocklist` or `delete` with 400, where upstream stores them. Turning `password_login` off or making a user an API user clears their TOTP.",
    applies: [],
  },
  {
    area: "Settings split (B139, D154)",
    summary:
      "A project host's `GET` and `PUT /api/settings` read and write its project keys only (14-projects section 4): the brand, consent, content, public pages and the read-only `app.root_url`. The instance keys (SMTP, `messaging.max_send_rate`, the `ses.api_*` keys, bounce processing and its providers, `security.trusted_proxies`, `security.session_duration`, `security.oidc`, `webhooks.block_private_addresses`, `sources.private_hosts`, `sources.enabled`, maintenance, slow-query caching, `upload.provider` and `upload.s3.*` and the admin appearance) are stored once for every project and change only through the instance host's `/api/instance/settings`, with the instance session; they are not in this document. A `PUT /api/settings` that names any other key, an instance key or a key that is no setting, is a 400 that names it, with nothing written; upstream ignores an unknown key and stores every key in one table.",
    applies: ["/api/settings"],
  },
  {
    area: "Campaign pacing keys removed (B141, D155)",
    summary:
      "`app.concurrency`, `app.message_rate`, `app.batch_size`, `app.message_sliding_window`, `app.message_sliding_window_duration` and `app.message_sliding_window_rate` do not exist: one instance dispatcher paces every send at `messaging.max_send_rate` (14-projects section 7), and a campaign claims at most the slots it is granted. A `PUT /api/settings` or `/api/instance/settings` that names one is a 400 that names it, with nothing written; upstream paces each campaign with them.",
    applies: ["/api/settings"],
  },
  {
    area: "Inert bounce provider settings (B35, D89)",
    summary:
      "`bounce.sendgrid_enabled`, `bounce.sendgrid_key`, `bounce.postmark`, `bounce.forwardemail`, `bounce.lettermint`, `bounce.azure` and `bounce.mailboxes` are accepted and stored by the instance settings API (B139) for listmonk API compatibility; no effect; SES is the only provider (D89). The instance Settings page's Bounces tab shows only Amazon SES.",
    applies: [],
  },
  {
    area: "Inert admin settings (B40, D89)",
    summary:
      "`upload.s3.*`, `messengers`, `app.lang`, and the SMTP `max_msg_retries` and `msg_retry_delay` are accepted and stored by the settings API for listmonk API compatibility (`app.lang` by a project's, the others by the instance's, B139); no effect; no admin control (D89).",
    applies: ["/api/settings"],
  },
  {
    area: "Dropped `GET /api/config`",
    summary:
      "404. The admin pages get what they need in the `window._LM_CONFIG` of each page, and each setting has its own API.",
    applies: [],
  },
  {
    area: "Dropped `GET /api/lang/:lang`",
    summary:
      "404. Translations are rendered on the server, and a page embeds the keys its scripts use as `window._LM_I18N`.",
    applies: [],
  },
  {
    area: "Dropped `GET /api/about`",
    summary:
      "404. Its Go runtime report and update information mean nothing for this executable: `GET /api/health` answers for liveness and `GET /api/openapi.json` names the version.",
    applies: [],
  },
  {
    area: "Dropped `GET /api/events`",
    summary:
      "404. The stream of live errors gives way to polling the sanitized `GET /api/logs`, which the logs page does.",
    applies: [],
  },
  {
    area: "Instance admin (B140)",
    summary:
      "Changing the admin copy's name, status, type, roles or login, or deleting it: 403. Its name is 409 for others.",
    applies: ["PUT /api/users/{id}"],
  },
  {
    area: "Projects: host routing and instance routes (B138b–B143b, D151, D153, D154, D156, D157, D159, D162)",
    summary:
      "The request's `Host` picks the project; a credential works only on its project's host. Instance routes are undocumented here. No route names another project.",
    applies: [],
  },
  {
    area: "Public custom JS on the instance host (B172, D200)",
    summary:
      "On the instance host and hosts no project claims, `/public/custom.js` is an empty script: the primary project's `appearance.public.custom_js` does not run where the instance credentials are typed. The instance login pages load no custom asset. Upstream serves the setting.",
    applies: [],
  },
  {
    area: "Public custom code is the instance admin's (D201)",
    summary:
      "`appearance.public.custom_css` and `appearance.public.custom_js` are written only by the instance admin (the instance's Projects page). A project write that changes either is 403 naming the key; one that leaves them out or repeats the stored value succeeds. A non-empty `custom_js` stored before this release is served as an empty `/public/custom.js` on every host until the instance admin saves it. No sign-in, 2FA, forgot or reset page loads custom assets or the project's favicon, and each sends `frame-ancestors 'none'`. Upstream lets any settings manager write them and loads them on its login pages.",
    applies: ["PUT /api/settings", "PUT /api/settings/{key}"],
  },
  {
    area: "Instance admin's copy proves its password (D201)",
    summary:
      "The admin's copy changes its own password or email (PUT /api/profile, PUT /api/users/{id}) only with `current_password`, and enrols TOTP only with `password`; both write through to the instance account. A new password also removes every push device of the instance. Other users are unchanged. Upstream has no instance account.",
    applies: ["PUT /api/profile", "PUT /api/users/{id}", "/api/users/{id}/twofa"],
  },
  {
    area: "Sort direction (`order`)",
    summary:
      "`order` takes `asc`, `ASC` or `Asc` (any case) on every endpoint that documents it. Upstream's documented `ASC` sorts descending, so a client that reads the enum gets the wrong order there.",
    applies: [
      "GET /api/lists",
      "GET /api/templates",
      "GET /api/campaigns",
      "GET /api/subscribers",
      "GET /api/users",
      "GET /api/roles/users",
      "GET /api/roles/lists",
      "GET /api/bounces",
    ],
  },
  {
    area: "Public export mail budget (D122, B125)",
    summary:
      "The data mail is throttled per subscriber, one in ten minutes, on the opt-in mail's window and allowance; a request inside the window gets the same page and sends nothing. Upstream mails on every request.",
    applies: [],
  },
  {
    area: "Personal page headers (D122, B125)",
    summary:
      "Every HTML answer under /m/, /subscription/ and /campaign/ sends no-store caching, no-referrer, X-Frame-Options DENY and frame-ancestors 'none' (merged into a page's own CSP), except the signup form at /subscription/form, which sends no-store and no-referrer only and may be framed. Upstream sends none.",
    applies: [],
  },
  {
    area: "Private webhook targets (D122, B125)",
    summary:
      "webhooks.block_private_addresses is on by default, refusing private, loopback, link-local and unique-local targets at delivery, with no redirects. An upgrade turns a stored false on once, and at every start while the block is on the log names each enabled webhook it refuses. Outbound webhooks are native.",
    applies: [],
  },
  {
    area: "Generated text alternative (D118, B120)",
    summary:
      "An HTML message with no explicit alt body is sent as multipart/alternative, with a text/plain part generated from the HTML: hidden and invisible content is dropped and links read `text <URL>`, with `<URL>` alone when the text is the URL. An explicit altbody is sent unchanged. Upstream sends the HTML part alone.",
    applies: [],
  },
  {
    area: "Public page copy (B126, D123)",
    summary:
      "The public pages say what happened: an invalid link reads 'This link is not valid.', an old link after a wipe reads 'This link has expired or the data was removed.', an unknown page is 'Page not found' with no footer, every result, error and missing page links back to app.site_url when it is set, and a disabled subscription form answers the branded 'Page not found'. The header logo links to app.site_url, else the subscription page, else nowhere. The API's messages are unchanged. Upstream names a missing record and links a logo to an empty href.",
    applies: [],
  },
  {
    area: "Wipe confirmation (B126, D123)",
    summary:
      "A wipe takes two POSTs: the first answers a confirmation page that deletes nothing, and the page's button posts confirm=true to the same path, which deletes. A wipe POST without confirm=true changes nothing. No browser dialog. Upstream deletes on the first POST behind a confirm() dialog.",
    applies: [],
  },
  {
    area: "Already unsubscribed links (B126, D123)",
    summary:
      "A marketing link revisited after the person is unsubscribed from every list it covers says so, with no form. It names only public lists, decided by membership whatever the list's type, and keeps the privacy forms and the manage link. The manage view still lists what remains. Upstream shows the unsubscribe form again.",
    applies: [],
  },
  {
    area: "Transactional link states (B126 r2, D123 item 8)",
    summary:
      "A transactional send's unsubscribe link reads its subscriber's memberships. An open opt-in gets a form that names only public lists and cancels only pending opt-ins; with no open membership it says already unsubscribed; a confirmed membership gets the manage view, or with preferences off a pointer to a marketing link. Its privacy forms act through its own paired path, and blocklist is refused. The form never offers to unsubscribe from a list the person is still on.",
    applies: [],
  },
  {
    area: "Mail branding (B126, D123)",
    summary:
      "The data mail's subject is 'Your data from <site>', with a generated text part, the site's logo or name and the wording 'the data this mailing service holds about you'. The opt-in mail is branded the same way, and the admin's system mails name the site. No mail or public page carries a product credit. Upstream uses listmonk's default look and the subject 'Your data'.",
    applies: [],
  },
  {
    area: "Operator UI (D214)",
    summary:
      "Operator pages have slashless URLs under /_/. The /_ shortcut opens the dashboard. A valid session skips the login form and returns to the local UI destination with its query. On the shared origin a completed administrator login sets both host-only sessions, each with its own CSRF token. Either logout revokes both sessions presented. Project-only users get only a project session.",
    applies: [],
  },
  {
    area: "Brand settings and no credit (B129, D127)",
    summary:
      "appearance.brand.accent (hex only), appearance.brand.font (system-sans, system-serif, system-mono or a Google Fonts family name) and appearance.brand.header (auto, logo, name or logo_and_name) are native settings, validated when saved. The public pages apply them as custom properties, and the subscriber mails as inline styles. The public pages and the campaign and sample templates carry no 'Powered by listmonk' footer, and the admin profile links the source. With no logo URL the header is the site name, never a bundled image. A new install's sender and return path are placeholders that name no product. Upstream has neither the settings nor the credit-free output.",
    applies: [],
  },
  {
    area: "Public manage link and all-lists option (B130, D128)",
    summary:
      "The unsubscribe page offers 'Manage preferences' and the manage view a preference form only when the subscriber has a public list to manage; with none, the manage view keeps the privacy actions only. privacy.allow_preferences stays the explicit switch. The public option 'Unsubscribe from all mailing lists' unsubscribes from every list and records a marketing suppression (the one a self-wipe leaves, D125), so no marketing mail and no marketing enrollment follows, while transactional mail and transactional sequence steps keep flowing. It is not a blocklist: the status stays enabled, the webhook is subscriber.unsubscribed with data.suppressed true (a single-list unsubscribe omits the field), and the admin blocklist still stops every mail. Upstream's box blocklists the subscriber, and upstream always shows the manage link and an empty form.",
    applies: [],
  },
  {
    area: "Preference center (B147, D160)",
    summary:
      "The manage view is a preference center. privacy.preference_fields (a project setting, empty by default) lists the subscriber attributes it shows, each with a key, a label, a type (text, number, boolean, date or select), whether subscribers may edit it, and its rules (required, min and max as a text length or a number range, a select's allowed values). A marketing or campaign manage save that carries profile=true (a JSON body: an attribs object) writes only the editable fields, checked on the server; any other attribute key is ignored and never written, and an invalid value is a 400 that writes nothing. A transactional manage view shows no profile field, as it shows no name (D137), and offers double opt-in lists only (D167). A paired manage view offers every active public list the subscriber is not on, with its description, to opt in to: a checked one is joined as a public signup joins it (unconfirmed; a double opt-in list pends its opt-in mail, sent by the opt-in loop under app.send_optin_confirmation and the per-address window). A blocklisted or marketing-suppressed subscriber is offered none and joins none. Upstream's manage view edits the name and unchecks current lists only, and ignores a list UUID the subscriber has no membership of.",
    applies: [],
  },
  {
    area: "Transactional template data carries the brand (B130, D128)",
    summary:
      "A transactional template's data, for POST /api/tx, a sequence step and their previews, carries the eight brand values a campaign's data carries (logo_url, site_name, site_url, brand_accent, brand_link, brand_on_accent, brand_font, brand_header), at the top level beside subscriber and data. They are additive: no existing key moves. Upstream's transactional data has none of them.",
    applies: ["POST /api/tx"],
  },
  {
    area: "Site URL setting (B126, D123)",
    summary:
      "app.site_url is a native setting for the operator's own site, empty by default, validated like the D107 root URL, except that a query string is allowed. The logo and back links point to it. The root URL is iglo.email's own address and cannot serve. Upstream has no such setting.",
    applies: [],
  },
  {
    area: "Dropped features",
    summary:
      "Their endpoints return 404: `/api/admin/reload`, OIDC routes, update checks, and anything listed as dropped in Scope.",
    applies: [],
  },
  {
    area: "Stable error `code` and Retry-After (B131, D129)",
    summary:
      "Every API error keeps listmonk's `message` and adds a `code` from one fixed snake_case list (`src/server/error-codes.ts`), listed per response in this document. Every 429 and 503 sends `Retry-After` in seconds, 1 s and 30 s where the route names no wait. Both are additive, so no client that reads `message` breaks. The one error without a code is the plain-text `400` for an API path that does not decode, which keeps listmonk's bytes (D138). Upstream has neither.",
    applies: ["/api/"],
  },
  {
    area: "Address conflicts name the holder (B131, D129)",
    summary:
      "A write that names an e-mail another subscriber holds answers 409 `email_conflict` and writes nothing. The body names that subscriber's `conflict.external_id` only when the holder has one and the caller manages one of its lists, so a scoped caller learns nothing of a subscriber it cannot see. The event API also claims such an address for an event's external ID when its holder has no external ID and the caller manages the holder: the holder keeps its lists and history, and nothing is created. Upstream answers 409 with its message only.",
    applies: [
      "POST /api/subscribers",
      "PUT /api/subscribers/{id}",
      "PUT /api/subscribers/external",
      "PUT /api/subscribers/external/{external_id}",
      "POST /api/subscriber-events",
      "POST /api/subscriber-events/batch",
    ],
  },
  {
    area: "Notification addresses (B117a, D136)",
    summary:
      "`app.notify_emails` is checked on save, every address with the rule `app.from_email` uses. A blank entry is kept. An address already stored is not checked again, and a send still skips a stored invalid one with a log line. Upstream stores any value.",
    applies: ["PUT /api/settings", "PUT /api/settings/{key}"],
  },
  {
    area: "Settings checked on save (B117a, D136)",
    summary:
      "A value the server reads is checked when its feature is on and the value changed: the vacuum cron, `upload.s3.expiry` (a positive duration), the SMTP `idle_timeout` (1 s to 5 min) and `msg_retry_delay` (a duration). An empty S3 expiry, idle timeout or retry delay is accepted; an empty vacuum cron (while vacuum is on) is refused. Upstream stores these as sent.",
    applies: ["PUT /api/settings", "PUT /api/settings/{key}"],
  },
  {
    area: "From address encoded words (B117a, D136)",
    summary:
      "`app.from_email` refuses an encoded word with no charset or an encoding other than B or Q, where upstream keeps it as literal text, wherever the word stands. An unsupported charset keeps upstream's rule. An entry already stored is not checked again.",
    applies: ["PUT /api/settings", "PUT /api/settings/{key}"],
  },
  {
    area: "Trusted URL port and userinfo (B117a, D136)",
    summary:
      "`security.trusted_urls` refuses a port outside 1 to 65535 and a user name or password in the URL. An entry already stored is not checked again. Upstream accepts both.",
    applies: ["PUT /api/settings", "PUT /api/settings/{key}"],
  },
  {
    area: "Template division (B117f, D134, lead decision 1)",
    summary:
      "`divided_by` is a decimal, as LiquidJS's is: `10 | divided_by: 4` is 2.5. A whole-number result is `divided_by: 4, true`, which rounds down; a `floor` filter is refused. Shopify's documented integer division gives 2 for the same expression.",
    applies: ["/api/templates"],
  },
];
