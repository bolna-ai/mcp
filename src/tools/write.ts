import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { bolnaFetch } from "../lib/bolna-client";
import { toErrorResult } from "../lib/errors";
import { getApiKey } from "../lib/auth";
import { agentIdSchema, apiKeyOverrideSchema, e164Phone } from "./schemas";
import {
  type Composition,
  compositionFromPlainPrompts,
  compositionSchema,
  hasRichNodes,
  isGraphAgent,
  plainPromptsError,
  withoutLanguagePrompts,
} from "./agent-prompt";

const jsonResult = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

const inputError = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true as const,
});

// Faithful to POST /v2/agent's request body (see tools/index.ts comment
// block). Provider-shaped sub-objects (llm_agent/synthesizer/transcriber/
// input/output/task_config) vary by provider, so they're passed through as
// records rather than re-modeled field-by-field.
const taskSchema = z
  .object({
    task_type: z.enum(["conversation", "extraction", "summarization"]),
    toolchain: z
      .object({
        execution: z.enum(["parallel", "sequential"]),
        pipelines: z.array(z.array(z.string())),
      })
      .passthrough(),
    tools_config: z
      .object({
        llm_agent: z.record(z.any()),
        synthesizer: z.record(z.any()),
        transcriber: z.record(z.any()),
        input: z.record(z.any()),
        output: z.record(z.any()),
      })
      .passthrough(),
    task_config: z.record(z.any()).optional(),
  })
  .passthrough();

const agentConfigSchema = z
  .object({
    agent_name: z.string().min(1, "agent_name must not be empty"),
    tasks: z.array(taskSchema).min(1, "at least one task is required"),
    agent_welcome_message: z.string().optional(),
    webhook_url: z.string().url().optional(),
    agent_type: z.string().optional(),
    calling_guardrails: z.record(z.any()).optional(),
    ingest_source_config: z.record(z.any()).optional(),
  })
  .passthrough();

const taskPromptSchema = z.object({ system_prompt: z.string().min(1) }).passthrough();

const agentPromptsSchema = z
  .record(taskPromptSchema)
  .refine((p) => Object.keys(p).length > 0, {
    message: "agent_prompts must include at least one task prompt (e.g. task_1)",
  });

const patchAgentConfigSchema = z
  .object({
    agent_name: z.string().min(1, "agent_name must not be empty").optional(),
    agent_welcome_message: z.string().optional(),
    // null (or "") removes the agent's webhook.
    webhook_url: z.union([z.string().url(), z.literal("")]).nullable().optional(),
    synthesizer: z
      .object({ provider: z.string(), provider_config: z.record(z.any()) })
      .passthrough()
      .optional(),
    ingest_source_config: z.record(z.any()).optional(),
    telephony_provider: z
      .enum(["twilio", "plivo", "exotel", "vobiz", "sip-trunk", "trunk", "default"])
      .optional(),
  })
  .passthrough();

const patchAgentPromptsSchema = z.record(
  z.object({ system_prompt: z.string().min(1).optional() }).passthrough()
);

export function registerWriteTools(server: McpServer) {
  server.registerTool(
    "create_agent",
    {
      title: "Create agent",
      description:
        "Creates a new voice AI agent in the connected Bolna account with the given name, prompt, and model configuration. Returns the new agent's ID. Give the prompt as composition_by_language, or as plain agent_prompts (task_1.system_prompt only; other tasks' prompts aren't used on calls, plus multilingual_config.languages.<code>.system_prompt per language), which is saved as one text node per language. The agent is created with the v3 Agent API (api_version v3), as the dashboard does; a graph agent (llm_agent.agent_type graph_agent) is created with /v2/agent and plain agent_prompts. See https://docs.bolna.ai/api-reference/agent/v2/create for the agent_config schema.",
      inputSchema: {
        agent_config: agentConfigSchema,
        composition_by_language: compositionSchema.optional(),
        agent_prompts: agentPromptsSchema.optional(),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Create agent", readOnlyHint: false, destructiveHint: false },
    },
    async ({ agent_config, composition_by_language, agent_prompts, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      if (Boolean(composition_by_language) === Boolean(agent_prompts)) {
        return inputError("Give the prompt as exactly one of composition_by_language or agent_prompts.");
      }
      const graph = isGraphAgent(agent_config);
      if (graph && composition_by_language) {
        return inputError("Graph agents take agent_prompts, not composition_by_language: they aren't on the v3 Agent API yet.");
      }
      const promptsError = !graph && agent_prompts ? plainPromptsError(agent_prompts) : null;
      if (promptsError) return inputError(promptsError);
      try {
        // Stamped "mcp" (not caller-configurable) so Bolna can attribute
        // agents created through this MCP server, distinct from
        // dashboard/API/agent-builder creations. Top-level key, per API contract
        // — NOT nested inside agent_config.
        if (graph) {
          const result = await bolnaFetch("/v2/agent", apiKey, {
            method: "POST",
            body: { agent_config, agent_prompts, creation_source: "mcp" },
          });
          return jsonResult(result);
        }
        const body = composition_by_language
          ? { agent_config: withoutLanguagePrompts(agent_config), composition_by_language }
          : compositionFromPlainPrompts(agent_config, agent_prompts!);
        const result = await bolnaFetch("/v3/agent", apiKey, {
          method: "POST",
          body: { ...body, creation_source: "mcp" },
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "update_agent",
    {
      title: "Update agent",
      description:
        "Partially updates an existing Bolna agent's properties such as name, welcome message, prompt, webhook URL, or voice settings. Only the provided fields are changed. This modifies the live agent configuration. To change the prompt, prefer composition_by_language: take it from get_agent, edit it, and send it back whole (it replaces the prompt in every language, keeping variable and tool nodes). Plain agent_prompts work on an agent whose prompt is plain text; on an agent whose prompt has variable, function tool or language value nodes they are refused, since they would replace it with one text node. This holds for graph agents too: their prompt can be updated either way.",
      inputSchema: {
        agent_id: agentIdSchema,
        agent_config: patchAgentConfigSchema.optional(),
        composition_by_language: compositionSchema.optional(),
        agent_prompts: patchAgentPromptsSchema.optional(),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Update agent", readOnlyHint: false, destructiveHint: true },
    },
    async ({ agent_id, agent_config, composition_by_language, agent_prompts, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      if (!agent_config && !agent_prompts && !composition_by_language) {
        return inputError("Provide at least one of agent_config, composition_by_language or agent_prompts to update.");
      }
      if (composition_by_language && agent_prompts) {
        return inputError("Send the prompt as composition_by_language or agent_prompts, not both.");
      }
      try {
        if (agent_prompts) {
          // A plain prompt would replace a rich one with a single text node on the live agent, so a rich prompt
          // is only changed through its composition.
          const agent = await bolnaFetch<{ composition_by_language?: Composition | null }>(
            `/v2/agent/${encodeURIComponent(agent_id)}`,
            apiKey
          );
          if (hasRichNodes(agent.composition_by_language)) {
            return inputError(
              "This agent's prompt has variable, function tool or language value nodes, which plain agent_prompts " +
                "would replace with one text node. Take composition_by_language from get_agent, edit it, and send it " +
                "back as composition_by_language. To replace it with plain text on purpose, send one text node per language."
            );
          }
        }
        // A composition goes through the v3 Agent API, which takes it for v2 and v3 agents alike without
        // changing their api_version; everything else keeps the v2 PATCH.
        const result = await bolnaFetch(
          composition_by_language
            ? `/v3/agent/${encodeURIComponent(agent_id)}`
            : `/v2/agent/${encodeURIComponent(agent_id)}`,
          apiKey,
          {
            method: "PATCH",
            body: composition_by_language ? { agent_config, composition_by_language } : { agent_config, agent_prompts },
          }
        );
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err, { agentId: agent_id });
      }
    }
  );

  server.registerTool(
    "delete_agent",
    {
      title: "Delete agent",
      description:
        "Permanently deletes a Bolna agent and its related data, including batches and execution history. This cannot be undone.",
      inputSchema: {
        agent_id: agentIdSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Delete agent", readOnlyHint: false, destructiveHint: true },
    },
    async ({ agent_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch(
          `/v2/agent/${encodeURIComponent(agent_id)}`,
          apiKey,
          { method: "DELETE" }
        );
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err, { agentId: agent_id });
      }
    }
  );

  server.registerTool(
    "start_outbound_call",
    {
      title: "Start outbound call",
      description:
        "Initiates a real outbound phone call from a Bolna voice AI agent to the given recipient number. Optionally pass a from-number and dynamic variables for prompt personalization. This places a live call and consumes account balance. Returns the execution ID for tracking via get_execution.",
      inputSchema: {
        agent_id: agentIdSchema,
        recipient_phone_number: e164Phone(),
        from_phone_number: e164Phone().optional(),
        user_data: z.record(z.any()).optional(),
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Start outbound call", readOnlyHint: false, destructiveHint: true },
    },
    async (
      { agent_id, recipient_phone_number, from_phone_number, user_data, api_key },
      extra
    ) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const result = await bolnaFetch("/call", apiKey, {
          method: "POST",
          body: {
            agent_id,
            recipient_phone_number,
            from_phone_number,
            user_data,
            // Stamped "mcp" (not caller-configurable) so Bolna can tell which calls came through the MCP.
            creation_source: "mcp",
          },
        });
        return jsonResult(result);
      } catch (err) {
        return toErrorResult(err, { agentId: agent_id });
      }
    }
  );
}
