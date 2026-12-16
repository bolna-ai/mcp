import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { bolnaFetch } from "../lib/bolna-client";
import { toErrorResult } from "../lib/errors";
import { getApiKey } from "../lib/auth";
import {
  agentIdSchema,
  apiKeyOverrideSchema,
  executionIdSchema,
  pageNumberSchema,
  pageSizeSchema,
  paginate,
  asList,
} from "./schemas";

interface AgentV2Summary {
  id: string;
  agent_name: string;
  agent_status: string;
  created_at: string;
}

interface AgentExecution {
  id: string;
  status: string;
  termination_reason?: string | null;
  conversation_duration: number | null;
  created_at: string;
  telephony_data?: {
    to_number?: string;
    from_number?: string;
    provider?: string;
  };
}

// GET /v2/agent/{agent_id}/executions returns a paginated envelope, not a
// bare array (confirmed against the live API — the docs page implied a bare
// array of items).
interface AgentExecutionsPage {
  data: AgentExecution[];
  total: number;
  has_more: boolean;
  page_number: number;
  page_size: number;
}

interface PhoneNumber {
  id: string;
  phone_number: string;
  agent_id: string;
  telephony_provider: string;
  rented: boolean;
  price: string;
  created_at: string;
  renewal_at: string;
}

interface Batch {
  batch_id: string;
  status: string;
  scheduled_at: string | null;
  created_at: string;
}

const jsonResult = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

// Pipeline internals GET /executions/{id} returns to admin keys. On a 30s+
// call they run ~60KB (latency_dict alone ~26KB) against a ~2KB transcript,
// and the model re-reads every byte on each later step of the turn.
// get_execution_debug is the tool for latency and usage questions.
const EXECUTION_INTERNALS = [
  "latency_dict",
  "meta_info",
  "call_details",
  "usage_breakdown",
  "tool_call_logs",
  "asr_endpoint",
  "asr_routes",
  "agent_extraction_usage",
];

function withoutInternals(execution: unknown): unknown {
  if (!execution || typeof execution !== "object" || Array.isArray(execution)) return execution;
  const slim = { ...(execution as Record<string, unknown>) };
  for (const key of EXECUTION_INTERNALS) delete slim[key];
  return slim;
}

export function registerReadTools(server: McpServer) {
  server.registerTool(
    "list_agents",
    {
      title: "List agents",
      description:
        "Lists voice AI agents in the connected Bolna account with their IDs, names, statuses, and creation dates. Use this to find an agent's ID before fetching details, updating it, or placing a call. Paginated.",
      inputSchema: {
        page_number: pageNumberSchema,
        page_size: pageSizeSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "List agents", readOnlyHint: true, openWorldHint: true },
    },
    async ({ page_number, page_size, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const agents = asList<{
          id: string;
          agent_name: string;
          agent_status: string;
          created_at: string;
        }>(await bolnaFetch<unknown>("/v2/agent/all", apiKey), "GET /v2/agent/all");
        const page = paginate(agents, page_number, page_size);
        const summaries: AgentV2Summary[] = page.map((a) => ({
          id: a.id,
          agent_name: a.agent_name,
          agent_status: a.agent_status,
          created_at: a.created_at,
        }));
        return jsonResult({
          page_number,
          page_size,
          total: agents.length,
          agents: summaries,
        });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "get_agent",
    {
      title: "Get agent details",
      description:
        "Retrieves the full configuration of a single Bolna voice AI agent by ID, including prompts, model settings, voice settings, and tasks. composition_by_language is the live prompt as nodes per language, the form update_agent takes back; it is null when the agent has none, and calls then use the plain agent_prompts. api_version (v2 or v3) is the API the agent was created with. Use list_agents first if the agent ID is unknown.",
      inputSchema: {
        agent_id: agentIdSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Get agent details", readOnlyHint: true, openWorldHint: true },
    },
    async ({ agent_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const agent = await bolnaFetch(
          `/v2/agent/${encodeURIComponent(agent_id)}`,
          apiKey
        );
        return jsonResult(agent);
      } catch (err) {
        return toErrorResult(err, { agentId: agent_id });
      }
    }
  );

  server.registerTool(
    "list_agent_versions",
    {
      title: "List agent versions",
      description:
        "Lists an agent's saved versions, newest first: each version once, with its id, version_name, tags, version_status and timestamps, and the live one marked is_current (also returned as current_version_id). Deleted versions aren't listed. Paginated; read has_more for the next page. Only listed versions can be A/B test arms: the id of any listed version works as an arm's agent_version_id in a workflow agent node's config.version_split; the arm follows the named version, so later edits saved into that version apply and a rename doesn't break it. Use list_agents first if the agent ID is unknown.",
      inputSchema: {
        agent_id: agentIdSchema,
        page_number: pageNumberSchema,
        page_size: pageSizeSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "List agent versions", readOnlyHint: true, openWorldHint: true },
    },
    async ({ agent_id, page_number, page_size, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const versions = await bolnaFetch(`/v2/agent/${encodeURIComponent(agent_id)}/versions`, apiKey, {
          query: { page_number, page_size },
        });
        return jsonResult(versions);
      } catch (err) {
        return toErrorResult(err, { agentId: agent_id });
      }
    }
  );

  server.registerTool(
    "list_agent_executions",
    {
      title: "List agent call history",
      description:
        "Lists past call executions for a specific Bolna agent, including call status, termination_reason (what happened to the call attempt, e.g. user_hung_up, no_answer, busy, voicemail_reached), duration, and timestamps. status is the lifecycle state; termination_reason is the outcome. Use this to review an agent's call history or find an execution ID for transcript lookup. Paginated. Defaults to the last 7 days if from/to are not given (the Bolna API requires a date range no wider than 7 days).",
      inputSchema: {
        agent_id: agentIdSchema,
        from: z
          .string()
          .datetime({ message: "from must be an ISO 8601 UTC timestamp" })
          .optional(),
        to: z
          .string()
          .datetime({ message: "to must be an ISO 8601 UTC timestamp" })
          .optional(),
        page_number: pageNumberSchema,
        page_size: pageSizeSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "List agent call history", readOnlyHint: true, openWorldHint: true },
    },
    async ({ agent_id, from, to, page_number, page_size, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const now = new Date();
        const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        const toParam = to ?? now.toISOString();
        const fromParam = from ?? sevenDaysAgo.toISOString();

        const page = await bolnaFetch<unknown>(
          `/v2/agent/${encodeURIComponent(agent_id)}/executions`,
          apiKey,
          {
            query: {
              from: fromParam,
              to: toParam,
              page_number,
              page_size,
            },
          }
        );

        // asList unwraps the documented `{data, total, has_more, ...}`
        // envelope and equally accepts the bare array the docs page implied
        // (see the comment block in tools/index.ts). The envelope's own
        // paging metadata is echoed when present, derived when it isn't.
        const rows = asList<AgentExecution>(
          page,
          `GET /v2/agent/${agent_id}/executions`
        );
        const envelope: Partial<AgentExecutionsPage> =
          page && typeof page === "object" && !Array.isArray(page)
            ? (page as AgentExecutionsPage)
            : {};

        const summaries = rows.map((e) => ({
          id: e.id,
          status: e.status,
          termination_reason: e.termination_reason ?? null,
          conversation_duration: e.conversation_duration,
          created_at: e.created_at,
          telephony_data: e.telephony_data
            ? {
                to_number: e.telephony_data.to_number,
                from_number: e.telephony_data.from_number,
                provider: e.telephony_data.provider,
              }
            : undefined,
        }));

        return jsonResult({
          agent_id,
          from: fromParam,
          to: toParam,
          page_number: envelope.page_number ?? page_number,
          page_size: envelope.page_size ?? page_size,
          total: envelope.total ?? rows.length,
          has_more: envelope.has_more ?? false,
          executions: summaries,
        });
      } catch (err) {
        return toErrorResult(err, { agentId: agent_id });
      }
    }
  );

  server.registerTool(
    "get_execution",
    {
      title: "Get call details",
      description:
        "Retrieves details of a single call execution by ID, including the conversation transcript, call status (lifecycle state), termination_reason (what happened to the call, also on transfer_call_data), duration, telephony data, cost, and extracted_data (each question's result carries status completed | skipped and status_reason no_user_turn | start_rule | parent_mismatch | parent_missing; results stored before result status existed have no status and count as completed; a category whose LLM call failed is {}). Use list_agent_executions to find execution IDs. For latency, token usage or provider internals, use get_execution_debug.",
      inputSchema: {
        execution_id: executionIdSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "Get call details", readOnlyHint: true, openWorldHint: true },
    },
    async ({ execution_id, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const execution = await bolnaFetch(
          `/executions/${encodeURIComponent(execution_id)}`,
          apiKey
        );
        return jsonResult(withoutInternals(execution));
      } catch (err) {
        return toErrorResult(err, { executionId: execution_id });
      }
    }
  );

  server.registerTool(
    "list_phone_numbers",
    {
      title: "List phone numbers",
      description:
        "Lists all phone numbers in the connected Bolna account, including the telephony provider and creation date. Use this to find a from-number when placing outbound calls or to check available numbers.",
      inputSchema: { api_key: apiKeyOverrideSchema() },
      annotations: { title: "List phone numbers", readOnlyHint: true, openWorldHint: true },
    },
    async ({ api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        // Typed `unknown` deliberately: bolnaFetch's generic is an
        // unchecked cast, so asList does the runtime check instead.
        const numbers = await bolnaFetch<unknown>("/phone-numbers/all", apiKey);
        const trimmed: PhoneNumber[] = asList<PhoneNumber>(
          numbers,
          "GET /phone-numbers/all"
        ).map((n) => ({
          id: n.id,
          phone_number: n.phone_number,
          agent_id: n.agent_id,
          telephony_provider: n.telephony_provider,
          rented: n.rented,
          price: n.price,
          created_at: n.created_at,
          renewal_at: n.renewal_at,
        }));
        return jsonResult({ phone_numbers: trimmed });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.registerTool(
    "list_batches",
    {
      title: "List call batches",
      description:
        "Lists call batches for a specific Bolna agent, including batch status and schedule. Read-only; batch creation and scheduling are not available through this connector yet.",
      inputSchema: {
        agent_id: agentIdSchema,
        page_number: pageNumberSchema,
        page_size: pageSizeSchema,
        api_key: apiKeyOverrideSchema(),
      },
      annotations: { title: "List call batches", readOnlyHint: true, openWorldHint: true },
    },
    async ({ agent_id, page_number, page_size, api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const batches = asList<{
          batch_id: string;
          status: string;
          scheduled_at: string | null;
          created_at: string;
        }>(
          await bolnaFetch<unknown>(`/batches/${encodeURIComponent(agent_id)}/all`, apiKey),
          `GET /batches/${agent_id}/all`
        );
        const page = paginate(batches, page_number, page_size);
        const summaries: Batch[] = page.map((b) => ({
          batch_id: b.batch_id,
          status: b.status,
          scheduled_at: b.scheduled_at,
          created_at: b.created_at,
        }));
        return jsonResult({
          agent_id,
          page_number,
          page_size,
          total: batches.length,
          batches: summaries,
        });
      } catch (err) {
        return toErrorResult(err, { agentId: agent_id });
      }
    }
  );

  server.registerTool(
    "get_user_info",
    {
      title: "Get account info",
      description:
        "Retrieves the connected Bolna account's profile, current wallet balance, and concurrency limits. Use this to check remaining balance before placing calls.",
      inputSchema: { api_key: apiKeyOverrideSchema() },
      annotations: { title: "Get account info", readOnlyHint: true, openWorldHint: true },
    },
    async ({ api_key }, extra) => {
      const apiKey = getApiKey(extra as any, api_key);
      try {
        const user = await bolnaFetch("/user/me", apiKey);
        return jsonResult(user);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
