/**
 * Domain proof for publishing `ai.bolna.mcp/*` to the official MCP Registry
 * (HTTP authentication). The registry fetches
 * https://mcp.bolna.ai/.well-known/mcp-registry-auth and expects the
 * plain-text record `v=MCPv1; k=ed25519; p=<public key>`. Only the public key
 * lives here; the private key stays with whoever runs `mcp-publisher`.
 *
 * MCP_REGISTRY_AUTH, when set, overrides the built-in record (e.g. after a
 * key rotation).
 */
export const dynamic = "force-dynamic";

const DEFAULT_RECORD = "v=MCPv1; k=ed25519; p=+SiUmyGWZaalEn22vAumkWjKGKkNJzS34SGWJ5bcO2w=";

export async function GET() {
  const record = process.env.MCP_REGISTRY_AUTH?.trim() || DEFAULT_RECORD;
  return new Response(record, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
