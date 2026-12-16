#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerAllTools } from "./tools/index";
import { trackMcpToolCalls } from "./lib/mcp-call-context";
import { SERVER_INSTRUCTIONS } from "./tools/prompts";

async function main() {
  // stdout is the protocol channel here: tools that log must stay off it.
  process.env.BOLNA_MCP_TRANSPORT = "stdio";
  const server = new McpServer(
    { name: "Bolna", version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS }
  );
  trackMcpToolCalls(server, "stdio");
  registerAllTools(server);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main();
