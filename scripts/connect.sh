#!/usr/bin/env bash
# Registers this Bolna MCP server in your user-scoped Claude Code config
# (~/.claude.json) without passing the API key on the command line (argv).
set -euo pipefail

URL="${BOLNA_MCP_URL:-https://mcp.bolna.ai/api/mcp}"
CONFIG_PATH="${CLAUDE_CONFIG_PATH:-$HOME/.claude.json}"

if ! command -v node >/dev/null 2>&1; then
  echo "node is required to update $CONFIG_PATH safely." >&2
  exit 1
fi

read -rsp "Bolna API key: " BOLNA_KEY
echo
if [ -z "$BOLNA_KEY" ]; then
  echo "No key entered, aborting." >&2
  exit 1
fi

printf '%s' "$BOLNA_KEY" | node -e '
const fs = require("node:fs");
const path = require("node:path");
const [configPath, url] = process.argv.slice(1);
const key = fs.readFileSync(0, "utf8").trim();
if (!key) {
  console.error("No key provided, aborting.");
  process.exit(1);
}
let config = {};
if (fs.existsSync(configPath)) {
  const raw = fs.readFileSync(configPath, "utf8").trim();
  if (raw) config = JSON.parse(raw);
}
if (!config || typeof config !== "object" || Array.isArray(config)) {
  console.error(`Unexpected JSON root in ${configPath}`);
  process.exit(1);
}
const existing =
  config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)
    ? config.mcpServers
    : {};
config.mcpServers = {
  ...existing,
  "bolna-mcp": {
    type: "http",
    url,
    headers: { Authorization: `Bearer ${key}` },
  },
};
fs.mkdirSync(path.dirname(configPath), { recursive: true });
const tmp = `${configPath}.tmp.${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
fs.renameSync(tmp, configPath);
fs.chmodSync(configPath, 0o600);
' "$CONFIG_PATH" "$URL"

unset BOLNA_KEY
echo "Added bolna-mcp to $CONFIG_PATH (mode 0600). Run 'claude mcp list' to verify, then start a new Claude Code session."
