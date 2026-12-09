import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  handleMigrateApply,
  handleMigratePreview,
  handleMigrateRollback,
  migrationManifestSchema,
} from "@bolna/migrate/mcp";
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

const detailSchema = z
  .enum(["summary", "full"])
  .optional()
  .default("summary")
  .describe(
    "summary (default): counts, one line per resource and gaps grouped by reason, small enough to read for a large account. full: every request payload and gap plus the markdown report (can be hundreds of KB).",
  );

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
        "Dry-run migration from ElevenLabs, Vapi, Retell, or LiveKit SIP into Bolna. Reads source resources, validates against your Bolna account, and returns the migration plan, gap report (migrated / partial / manual / unsupported), and cutover checklist without creating anything. The default view is a compact summary; pass detail=full for every request payload.",
      inputSchema: { ...baseMigrationInput, detail: detailSchema },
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
            detail: args.detail,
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
        manifest: migrationManifestSchema
          .optional()
          .describe("Manifest from an earlier migrate_apply. Resources it lists are skipped, so a stopped run resumes (or batches continue) without duplicates."),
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
            manifest: args.manifest,
            detail: "summary" as const,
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
    "migrate_rollback",
    {
      title: "Roll back a platform migration",
      description:
        "Undo a migration: deletes the Bolna resources recorded in the manifest that migrate_apply returned (agents, knowledge bases, dispositions, SIP trunks, batches, and the sub-account if one was created). Run with dry_run=true first to see the list, then confirm=true to delete. Safe to repeat: resources that are already gone count as done. Phone numbers, inbound mappings and WhatsApp links are not removed.",
      inputSchema: {
        manifest: migrationManifestSchema.describe("The manifest returned by migrate_apply."),
        dry_run: z.boolean().optional().default(false).describe("List what would be deleted without deleting anything."),
        confirm: z.boolean().optional().describe("Must be true to delete (unless dry_run is true)."),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Roll back migration", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      const bolnaApiKey = getApiKey(extra as any, args.api_key);
      if (!bolnaApiKey) {
        return toErrorResult(new Error("Bolna API key is required for migrate_rollback."));
      }
      try {
        const result = await handleMigrateRollback(
          { manifest: args.manifest, dry_run: args.dry_run, confirm: args.confirm },
          { bolnaApiKey }
        );
        return jsonResult(result);
      } catch (err) {
        return migrationError(err);
      }
    }
  );
}
