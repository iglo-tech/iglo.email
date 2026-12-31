// MCP Streamable HTTP endpoint at /api/mcp (B34, D89, D91).
import type { RequestContext } from "@/server/context";
import { HttpError, errorResponse } from "@/server/response";
import type { Router } from "@/server/router";
import { cookie } from "@/users/auth";
import type { Authentication } from "@/users/auth";
import { GENERATED } from "@/mcp/generated";
import { SHARED_INBOX_EXCLUSIONS } from "@/mcp/coverage";
import { TOOLS, executeTool } from "@/mcp/tools";
import { answerMcp, MCP_BODY_LIMIT } from "@/mcp/protocol";

/** The longest project name the instructions quote (D159); a longer one is cut with "…". */
export const INSTRUCTIONS_NAME_LIMIT = 40;

/**
 * The longest run of whole graphemes that fits INSTRUCTIONS_NAME_LIMIT − 1 UTF-16 units, so the cut
 * never splits a surrogate pair or a combined emoji or accent.
 */
function cutName(flat: string): string {
  let cut = "";
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
    flat,
  )) {
    if (cut.length + segment.length > INSTRUCTIONS_NAME_LIMIT - 1) {
      break;
    }
    cut += segment;
  }
  return cut;
}

/**
 * What an agent reads first, in the initialize result (D108). About 1,500 characters at most, with
 * a project name of up to INSTRUCTIONS_NAME_LIMIT characters (D159). Every tool named here exists
 * in tools/list for an admin credential (test/mcp/agent-guidance.test.ts).
 */
export function instructions(project: string): string {
  const flat = project.replaceAll(/[\p{Cc}"\s]+/gu, " ").trim() || "this project";
  const name = flat.length > INSTRUCTIONS_NAME_LIMIT ? `${cutName(flat)}…` : flat;
  return [
    `iglo.email is an email server. This endpoint serves only the project "${name}", for an agent working for a person; applications use the REST API (/api/openapi.json) with the same permissions; this endpoint omits what the last paragraph names.`,
    "Before writing Liquid, read `template_reference`.",
    "To author a sequence step: `get_sequence`; change the step with `update_sequence_step`, or a template with `update_template`; render it with `preview_sequence_step`, giving a real `subscriber_id` or a `sample`; send a labelled test with `test_sequence_step`. Campaigns: `update_campaign`, `preview_campaign`, `send_campaign_test`.",
    "A test send's `true` means queued: ask the person to check their inbox. A test writes no send row; a test that fails to deliver (at SMTP time, or by a later bounce or complaint) appears in `get_logs`. Never repeat a send to check it, real or test.",
    "Real sends: `get_sends`; bounces: `get_bounces`. Before scheduling a large campaign, check `get_sending_capacity` with its `campaign_id`.",
    "A failed call returns the API's message as a tool error: fix the arguments it names. Sends are real mail: confirm addresses with the person first. Reading users and roles is a tool (`get_users`, `get_user_roles`); changes to users and roles, two-factor sign-in, bulk deletes, deletes addressed by a query, bulk changes selected by a query and replacing all settings are not tools; a person uses the admin UI. Uploads and answers are capped at 1 MiB.",
  ].join("\n\n");
}

export interface McpDeps {
  auth: Authentication;
  router: Router;
  /**
   * The name of the project this endpoint serves, named in the instructions (B145a); read on each
   * `initialize`, so a rename shows at once (B170, D198).
   */
  project?: () => string;
  sharedInbox?: boolean;
  /**
   * D188: whether the instance's sources module is on. Off, the source routes' tools are
   * not listed and a call of one is an unknown tool, as if absent. Omitted, the module is on.
   */
  sourcesEnabled?: () => boolean;
}

/** The operations of the source routes (D188), whose tools exist only while the module is on. */
const SOURCE_OPERATIONS = new Set(["testSourceSettings", "getSourceRetries"]);
const sharedExclusions = new Set(
  GENERATED.filter(({ operation }) => Object.hasOwn(SHARED_INBOX_EXCLUSIONS, operation.id)).map(
    ({ name }) => name,
  ),
);
const SOURCE_TOOLS: ReadonlySet<string> = new Set(
  GENERATED.filter((entry) => SOURCE_OPERATIONS.has(entry.operation.id)).map((entry) => entry.name),
);

export function registerMcpRoutes(router: Router, deps: McpDeps): void {
  // Shared production has no trusted account proof provider. Owner jobs are never project jobs.
  const present = (name: string) =>
    !(deps.sharedInbox && sharedExclusions.has(name)) &&
    (!SOURCE_TOOLS.has(name) || (deps.sourcesEnabled?.() ?? true));
  // GET /api/mcp answers 405 Method Not Allowed for Streamable HTTP servers without a stream. The
  // body is the API's JSON error, as the OpenAPI document declares for every 405.
  router.route("GET", "/api/mcp", () =>
    errorResponse(new HttpError(405, "Method Not Allowed", { Allow: "POST" }), "GET"),
  );

  router.route("POST", "/api/mcp", async (context: RequestContext) => {
    // 1. Origin validation: reuse auth.checkOrigin to validate Origin when present
    deps.auth.checkOrigin(context.request);

    // 2. Auth: existing API-user authentication on every request (Authorization: token user:key / Basic) or session cookie.
    // An unauthenticated request gets the API's normal 401 before any JSON-RPC processing.
    const authHeader = (context.request.headers.get("authorization") ?? "").trim();
    const session = cookie(context.request, "session");
    if (!authHeader && !session) {
      throw new HttpError(401, "unauthorized");
    }
    context.identity = deps.auth.authorize(context);

    const { request } = context;
    return answerMcp(request, {
      // 3. Request body bounds: 2 MiB like other API bodies.
      async body() {
        if (Number(request.headers.get("content-length") ?? "0") > MCP_BODY_LIMIT) {
          throw new HttpError(413, "Payload Too Large");
        }
        const bytes = await request.bytes();
        if (bytes.byteLength > MCP_BODY_LIMIT) {
          throw new HttpError(413, "Payload Too Large");
        }
        return bytes;
      },
      // B170 (D198): the project's current name, so a rename shows without a restart.
      instructions: () => instructions(deps.project?.() ?? ""),
      tools: () => TOOLS.filter((tool) => present(tool.name)),
      call: (name, args) =>
        executeTool(
          name,
          context.app,
          deps.router,
          authHeader,
          context.peerAddress,
          args,
          request.headers.get("cookie") ?? undefined,
          request.headers.get("x-csrf-token") ?? undefined,
          request.headers.get("origin") ?? undefined,
        ),
    });
  });
}
