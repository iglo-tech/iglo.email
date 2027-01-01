// The inbox's MCP endpoint (D221): POST /api/instance/inbox/mcp, one connection for the whole shared
// inbox, opened by a token of agent-tokens.ts.
//
// What a token may do is decided here and not in the list of tools: it reaches the inbox's own
// handlers only through OPERATIONS, so sending, "Send again", permanent deletion, the original
// files, mailboxes and imports have no way in, whatever a tool asks for.
import { AGENT_TOOLS, agentInstructions, runAgentTool } from "@/inbox/agent-tools";
import type { AgentTokens } from "@/inbox/agent-tokens";
import { answerInbox, DOCUMENT_COPIES } from "@/inbox/api";
import type { BodyRules, Room } from "@/inbox/body";
import { busy, SMALL_TEXT } from "@/inbox/renderer";
import type { Renderer } from "@/inbox/renderer";
import type { InboxScope } from "@/inbox/scope";
import type { ScopedInboxReads } from "@/inbox/scoped-reads";
import type { InboxStore } from "@/inbox/store";
import type { ScopedSummary } from "@/inbox/scoped-search";
import type { Draft, Folder, Mailbox, Quote, ThreadsChanged } from "@/inbox/types";
import { must } from "@/invariant";
import { answerMcp, MCP_BODY_LIMIT } from "@/mcp/protocol";
import type { RequestContext } from "@/server/context";
import { errorResponse, HttpError, ok } from "@/server/response";
import type { Router } from "@/server/router";
import type { ByteGate } from "@/tx/gate";
import type { InstanceAuth } from "@/users/instance-auth";

const OPERATIONS = [
  "GET /mailboxes",
  "GET /threads",
  "GET /threads/:uuid",
  "GET /messages/:uuid",
  "GET /messages/:uuid/quote",
  "GET /attachments/:uuid",
  "GET /drafts/:uuid",
  "POST /drafts",
  "PUT /drafts/:uuid",
  "DELETE /drafts/:uuid",
  "PATCH /threads",
] as const;
export type AgentOperation = (typeof OPERATIONS)[number];

/** Trash and spam empty themselves after a month, so moving mail there deletes it for good. */
const FOLDERS: ReadonlyArray<unknown> = ["inbox", "archive"] satisfies ReadonlyArray<Folder>;

interface Access {
  scope: InboxScope;
  reads: ScopedInboxReads;
  revision: string;
  revalidate(): void;
}
interface AgentCall extends Access, Pick<RequestContext, "request" | "params"> {
  query: URLSearchParams;
  instance: boolean;
  recheck(): void;
  json(): Promise<ReadonlyMap<string, unknown>>;
  body(rules: BodyRules): Promise<Uint8Array<ArrayBuffer>>;
}
interface AgentRoute {
  method: string;
  path: string;
  handler(call: AgentCall): Response | Promise<Response>;
}

export interface AgentRequest {
  uuid?: string;
  query?: URLSearchParams;
  body?: object;
}
/** What each operation answers, by the handlers' own types. */
export interface AgentAnswers {
  "GET /mailboxes": Array<Mailbox & { draft_count: number }>;
  "GET /threads": { threads: Array<ScopedSummary>; next: string | null };
  "GET /threads/:uuid": ScopedSummary & { messages: Array<AgentMessage> };
  "GET /messages/:uuid": AgentMessage;
  "GET /messages/:uuid/quote": Quote;
  "GET /attachments/:uuid": never;
  "GET /drafts/:uuid": Draft;
  "POST /drafts": Draft;
  "PUT /drafts/:uuid": Draft;
  "DELETE /drafts/:uuid": null;
  "PATCH /threads": ThreadsChanged;
}
export type AgentMessage = NonNullable<ReturnType<ScopedInboxReads["message"]>> & {
  served_addresses: Array<string>;
};
/** The inbox as a tool sees it. A refusal is the HttpError the app would get. */
export interface AgentInbox {
  /** The answer's `data`. */
  read<O extends AgentOperation>(operation: O, input?: AgentRequest): Promise<AgentAnswers[O]>;
  /** An attachment of `size` bytes, when there is room for the answer made of it. */
  file(uuid: string, size: number): Promise<Uint8Array>;
  /** A message's words. */
  text(uuid: string): Promise<string>;
  /** The conversation in the app. */
  link(thread: string): string;
}

interface Options {
  auth: Pick<InstanceAuth, "authorize" | "checkOrigin">;
  tokens: AgentTokens;
  /** Every route of the inbox; only OPERATIONS are taken from it. */
  routes: ReadonlyArray<AgentRoute>;
  store: Pick<InboxStore, "body">;
  renderer: Pick<Renderer, "readable">;
  /** The process's budget for attachments in memory. */
  attachments: Pick<ByteGate, "acquire">;
  /** The owner's access, for as long as `check` passes. */
  grant(check: () => void): Access;
  /** Throws while the inbox is off. */
  active(): void;
  limits: Parameters<typeof answerInbox>[1];
}

/**
 * The inbox for one token's requests: `check` is that token's, repeated before every operation, and
 * `hold` keeps what the answer takes in memory until it is made.
 */
export function openAgentInbox(
  options: Pick<Options, "routes" | "store" | "renderer" | "attachments" | "grant">,
): (context: RequestContext, check: () => void, hold: (room: Room) => void) => AgentInbox {
  const { store, renderer, attachments } = options;
  const handlers = new Map(
    OPERATIONS.map((operation) => [
      operation,
      must(
        options.routes.find((route) => `${route.method} ${route.path}` === operation),
        "inbox operation",
      ),
    ]),
  );

  return (context, check, hold) => {
    async function run(operation: AgentOperation, { uuid, query, body = {} }: AgentRequest) {
      const fields = new Map<string, unknown>(Object.entries(body));
      if (
        operation === "PATCH /threads" &&
        fields.has("folder") &&
        !FOLDERS.includes(fields.get("folder"))
      ) {
        throw new HttpError(403, "An agent moves mail only between the inbox and the archive.");
      }
      const access = options.grant(check);
      const params = new URLSearchParams(query);
      params.set("revision", access.revision);
      return must(handlers.get(operation), "inbox operation").handler({
        ...access,
        request: context.request,
        params: uuid === undefined ? {} : { uuid },
        query: params,
        instance: false,
        recheck: () => access.revalidate(),
        json: () => Promise.resolve(fields),
        body: () => Promise.reject(new HttpError(415)),
      });
    }
    return {
      async read<O extends AgentOperation>(operation: O, input: AgentRequest = {}) {
        const response = await run(operation, input);
        const answer: unknown = response.status === 204 ? null : await response.json();
        const data = answer && typeof answer === "object" && "data" in answer ? answer.data : null;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- our own handlers' answers
        return data as AgentAnswers[O];
      },
      async file(uuid, size) {
        const room = await attachments.acquire(size * DOCUMENT_COPIES);
        if (!room) {
          throw new HttpError(429, "Too many attachments are being read. Try again.");
        }
        hold(room);
        return (await run("GET /attachments/:uuid", { uuid })).bytes();
      },
      async text(uuid) {
        const { reads } = options.grant(check);
        if (!reads.message(uuid)) {
          throw new HttpError(404);
        }
        const { text_body: text, html_body: html } = store.body(uuid);
        // Mail without a text part is stored as one line of words, which is enough for search only.
        if (!html || text.includes("\n")) {
          return text;
        }
        const lines = await renderer.readable(() => {
          check();
          return store.body(uuid).html_body;
        });
        return lines?.trim() ? lines : text;
      },
      link: (thread) => new URL(`/_/inbox/_/t/${thread}`, context.app.bootstrap.rootUrl).href,
    };
  };
}

export function mountInboxAgent(router: Router, options: Options): void {
  const { auth, tokens, limits } = options;
  const inboxFor = openAgentInbox(options);

  const path = "/api/instance/inbox/mcp";
  router.route("GET", path, () =>
    errorResponse(new HttpError(405, "Method Not Allowed", { Allow: "POST" }), "GET"),
  );
  router.route("POST", path, (context) => {
    options.active();
    auth.checkOrigin(context.request);
    const check = tokens.authorize(context.request);
    return answerInbox(context, limits, false, check, (call) =>
      answerMcp(context.request, {
        body: () =>
          call.body({
            limit: MCP_BODY_LIMIT,
            free: SMALL_TEXT,
            enter: (bytes) => limits.texts.enter(bytes),
            busy,
          }),
        instructions: agentInstructions,
        tools: () => AGENT_TOOLS,
        call: (name, args) => {
          check();
          return runAgentTool(inboxFor(context, check, call.hold), name, args, context.app.logger);
        },
      }),
    );
  });

  // Only the instance admin's session issues, lists and revokes tokens: no token can make another.
  const manage = "/api/instance/inbox/agent-tokens";
  const session = (context: RequestContext) => () => {
    options.active();
    auth.authorize(context.request);
  };
  router.route("GET", manage, (context) => {
    session(context)();
    const response = ok(tokens.list());
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
  router.route("POST", manage, (context) => {
    const check = session(context);
    check();
    return answerInbox(context, limits, true, check, async (call) =>
      ok(tokens.create((await call.json()).get("name"))),
    );
  });
  router.route("DELETE", manage + "/:uuid", (context) => {
    session(context)();
    tokens.revoke(context.params["uuid"] ?? "");
    return new Response(null, { status: 204 });
  });
}
