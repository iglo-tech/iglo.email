// The Model Context Protocol over stateless Streamable HTTP (D91), apart from what a server offers:
// the project's endpoint (routes.ts) and the inbox's (src/inbox/agent.ts) answer through it.
import type { ToolDefinition } from "@/mcp/tools";
import { version } from "@/../package.json";

export const MCP_BODY_LIMIT = 2 * 1024 * 1024; // 2 MiB

const SUPPORTED_VERSIONS: ReadonlyArray<string> = ["2025-11-25", "2025-06-18", "2025-03-26"];
const LATEST_PROTOCOL_VERSION = "2025-11-25";

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

export interface McpResult {
  content: Array<McpContent>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpServer {
  /** The request's body, already held to its limit. */
  body(): Promise<Uint8Array>;
  /** What an agent reads first, in the initialize result (D108). */
  instructions(): string;
  tools(): ReadonlyArray<ToolDefinition>;
  /** Runs one of `tools()`. */
  call(name: string, args: Record<string, unknown>): Promise<McpResult>;
}

/** A parsed JSON object that is not an array: the only shape a JSON-RPC request can take here. */
function isRpcObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reply(id: string | number | null, answer: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...answer }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
const failure = (id: string | number | null, code: number, message: string, status = 200) =>
  reply(id, { error: { code, message } }, status);

/** Answers one request whose Origin and credential the caller has checked. */
export async function answerMcp(request: Request, server: McpServer): Promise<Response> {
  const requestedVersion = request.headers.get("mcp-protocol-version");
  if (requestedVersion !== null && !SUPPORTED_VERSIONS.includes(requestedVersion)) {
    return failure(
      null,
      -32_000,
      `Bad Request: Unsupported protocol version: ${requestedVersion} (supported versions: ${SUPPORTED_VERSIONS.join(", ")})`,
      400,
    );
  }

  const text = new TextDecoder().decode(await server.body());
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return failure(null, -32_700, "Parse error");
  }
  if (Array.isArray(body)) {
    return failure(null, -32_600, "Batch requests are not supported");
  }
  if (!isRpcObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return failure(null, -32_600, "Invalid Request");
  }
  // A notification, any message without an id, gets HTTP 202 with no body and runs no tool.
  if (!("id" in body) || body.id === undefined) {
    return new Response(null, { status: 202 });
  }
  const { id, method, params } = body;
  if (typeof id !== "string" && (typeof id !== "number" || !Number.isInteger(id))) {
    return failure(null, -32_600, "Invalid Request: invalid id");
  }

  switch (method) {
    case "ping": {
      return reply(id, { result: {} });
    }
    case "initialize": {
      // An unsupported requested version is answered with the latest supported one, not an error.
      const requested = isRpcObject(params) ? params.protocolVersion : undefined;
      return reply(id, {
        result: {
          protocolVersion:
            typeof requested === "string" && SUPPORTED_VERSIONS.includes(requested)
              ? requested
              : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "iglo.email", version },
          instructions: server.instructions(),
        },
      });
    }
    case "tools/list": {
      return reply(id, { result: { tools: server.tools() } });
    }
    case "tools/call": {
      if (!isRpcObject(params) || typeof params.name !== "string") {
        return failure(id, -32_602, "Invalid params");
      }
      const { name } = params;
      if (!server.tools().some((tool) => tool.name === name)) {
        return failure(id, -32_602, `Unknown tool: ${name}`);
      }
      return reply(id, {
        result: await server.call(name, isRpcObject(params.arguments) ? params.arguments : {}),
      });
    }
    default: {
      return failure(id, -32_601, "Method not found");
    }
  }
}
