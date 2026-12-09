import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { handleMigrateApply, handleMigratePreview } from "@bolna/migrate/mcp";
import { getApiKey } from "../lib/auth";
import { BolnaApiError, MissingApiKeyError, toErrorResult } from "../lib/errors";
import { apiKeyOverrideSchema } from "./schemas";

const jsonResult = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

const RESOURCE_KINDS = [
  "sub_account",
  "provider_key",
  "custom_model",
  "knowledgebase",
  "agent",
  "disposition",
  "sip_trunk",
  "phone_number",
  "inbound_mapping",
  "batch",
  "whatsapp",
] as const;

const baseMigrationInput = {
  source: z
    .enum(["elevenlabs", "vapi", "retell", "livekit"])
    .describe("Source voice platform to migrate via API (elevenlabs, vapi, retell, or livekit for SIP/numbers). For LiveKit/Pipecat local codebases, use the @bolna/migrate CLI or migrate-to-bolna skill."),
  source_api_key: z
    .string()
    .min(1)
    .describe("Source platform API key (ElevenLabs xi-api-key, Vapi Bearer key, Retell API key, or LiveKit API key). Used only for this call and never stored."),
  livekit_url: z.string().optional().describe("LiveKit server/cloud URL (required when source=livekit)."),
  livekit_api_secret: z.string().optional().describe("LiveKit API secret (required when source=livekit)."),
  agent_ids: z.array(z.string()).optional().describe("Optional list of specific agent/assistant IDs to migrate."),
  only: z.array(z.enum(RESOURCE_KINDS)).optional().describe("Optional subset of resource kinds to migrate."),
  include_beta_features: z
    .boolean()
    .optional()
    .default(true)
    .describe("Target Bolna beta features like graph_agent and /trunk/* SIP trunks (falls back if unavailable)."),
  api_key: apiKeyOverrideSchema(),
};

// Migration errors come from the source platform or from input checks, not only from Bolna,
// so the generic "Failed to reach the Bolna API" prefix would mislead.
function migrationError(err: unknown) {
  if (err instanceof BolnaApiError || err instanceof MissingApiKeyError) return toErrorResult(err);
  return {
    content: [{ type: "text" as const, text: `Migration failed: ${err instanceof Error ? err.message : String(err)}` }],
    isError: true as const,
  };
}

export function registerMigrationTools(server: McpServer) {
  server.registerTool(
    "migrate_preview",
    {
      title: "Preview platform migration to Bolna",
      description:
        "Dry-run migration from ElevenLabs, Vapi, Retell, or LiveKit SIP into Bolna. Reads source resources, validates against your Bolna account, and returns the exact migration plan, gap report (migrated / partial / manual / unsupported), and cutover checklist without creating anything.",
      inputSchema: baseMigrationInput,
      annotations: { title: "Preview migration", readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      const bolnaApiKey = getApiKey(extra as any, args.api_key);
      try {
        const result = await handleMigratePreview(
          {
            source: args.source,
            source_api_key: args.source_api_key,
            livekit_url: args.livekit_url,
            livekit_api_secret: args.livekit_api_secret,
            agent_ids: args.agent_ids,
            only: args.only,
            include_beta_features: args.include_beta_features,
          },
          { bolnaApiKey }
        );
        return jsonResult(result);
      } catch (err) {
        return migrationError(err);
      }
    }
  );

  server.registerTool(
    "migrate_apply",
    {
      title: "Apply platform migration to Bolna",
      description:
        "Executes a full-platform migration from ElevenLabs, Vapi, Retell, or LiveKit SIP into Bolna in dependency order (sub-account -> KBs -> agents/graph_agents -> dispositions -> /trunk/* SIP trunks -> batches). Always run migrate_preview first and pass confirm=true. Not idempotent: running it again creates duplicate resources, so keep the returned manifest to undo a run.",
      inputSchema: {
        ...baseMigrationInput,
        sub_account_name: z
          .string()
          .optional()
          .describe("Optional new Bolna sub-account name to isolate migrated resources."),
        confirm: z
          .boolean()
          .describe("Must be true to create resources in Bolna after reviewing migrate_preview."),
      },
      annotations: { title: "Apply migration", readOnlyHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      const bolnaApiKey = getApiKey(extra as any, args.api_key);
      if (!bolnaApiKey) {
        return toErrorResult(new Error("Bolna API key is required for migrate_apply."));
      }
      try {
        const result = await handleMigrateApply(
          {
            source: args.source,
            source_api_key: args.source_api_key,
            livekit_url: args.livekit_url,
            livekit_api_secret: args.livekit_api_secret,
            agent_ids: args.agent_ids,
            only: args.only,
            include_beta_features: args.include_beta_features,
            sub_account_name: args.sub_account_name,
            confirm: args.confirm,
          },
          { bolnaApiKey }
        );
        return jsonResult(result);
      } catch (err) {
        return migrationError(err);
      }
    }
  );
}
