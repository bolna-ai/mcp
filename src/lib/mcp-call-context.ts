import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export type McpSurface = "full" | "connector" | "stdio";

export interface McpCallContext {
  tool: string;
  surface: McpSurface;
}

const storage = new AsyncLocalStorage<McpCallContext>();

export function currentMcpCall(): McpCallContext | undefined {
  return storage.getStore();
}

type Handler = (...args: unknown[]) => unknown;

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
      (...args: unknown[]) => storage.run({ tool: name as string, surface }, () => (cb as Handler)(...args)),
      ...rest
    );
}
