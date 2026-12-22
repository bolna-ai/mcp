import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export type McpSurface = "full" | "connector" | "stdio";

export interface McpCallContext {
  tool: string;
  surface: McpSurface;
  /** Name of the MCP client app (see clientName), when the request said one. */
  client?: string;
}

const storage = new AsyncLocalStorage<McpCallContext>();

export function currentMcpCall(): McpCallContext | undefined {
  return storage.getStore();
}

/**
 * The caller's app name from its User-Agent: the first product token, lowercased and limited to
 * letters, digits, dot, dash and underscore. The version, any comment in parentheses and everything else
 * is dropped, so only an app name (e.g. "claude-code", "cursor") can ever come out. Undefined when
 * there is nothing usable.
 */
export function clientName(userAgent: string | null | undefined): string | undefined {
  const token = (userAgent ?? "").trim().split(/[\s/]/)[0]?.toLowerCase() ?? "";
  // The User-Agent is caller-controlled, so never let something shaped like a Bolna API key through.
  if (/^(bn|sa|sk)-/.test(token)) return undefined;
  return /^[a-z0-9][a-z0-9._-]{0,39}$/.test(token) ? token : undefined;
}

type Handler = (...args: unknown[]) => unknown;

// The tool callback's `extra` argument carries the HTTP request's headers. It is the last argument,
// since tools without input get (extra) and the rest get (args, extra).
function requestUserAgent(args: unknown[]): string | undefined {
  const extra = args[args.length - 1] as { requestInfo?: { headers?: Record<string, unknown> } } | undefined;
  const ua = extra?.requestInfo?.headers?.["user-agent"];
  return typeof ua === "string" ? ua : undefined;
}

/**
 * Runs every tool callback inside a context naming the tool and surface, so
 * bolnaFetch can tag the API calls it makes (see mcpRequestHeaders). Must be
 * installed before registerAllTools and before any surface filter wraps
 * registerTool, so it covers every tool without per-tool code.
 */
export function trackMcpToolCalls(server: McpServer, surface: McpSurface) {
  const registerTool = server.registerTool.bind(server) as unknown as Handler;
  (server as unknown as Record<string, Handler>).registerTool = (name, config, cb, ...rest) =>
    registerTool(
      name,
      config,
      (...args: unknown[]) =>
        storage.run({ tool: name as string, surface, client: clientName(requestUserAgent(args)) }, () =>
          (cb as Handler)(...args)
        ),
      ...rest
    );
}
